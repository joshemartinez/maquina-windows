//! Audio and text processing for dictation: resampling to Whisper's 16 kHz, speech detection and trimming,
//! and clean-up of the transcript.

pub const WHISPER_RATE: u32 = 16_000;

/// Resamples mono audio with a windowed-sinc (Hann) low-pass interpolator. The cut-off is scaled down when
/// decimating so frequencies above the new Nyquist limit do not alias into the speech band.
pub fn resample(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if input.is_empty() || from == 0 || to == 0 {
        return Vec::new();
    }
    if from == to {
        return input.to_vec();
    }

    let ratio = from as f64 / to as f64; // input samples consumed per output sample
    let cutoff = (to as f64 / from as f64).min(1.0); // fraction of the input Nyquist we keep
    let half_width = 12.0 / cutoff; // taps on each side, widened when the filter is narrower
    let out_len = ((input.len() as f64) / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);

    for n in 0..out_len {
        let centre = n as f64 * ratio;
        let first = (centre - half_width).ceil().max(0.0) as usize;
        let last = ((centre + half_width).floor() as usize).min(input.len() - 1);
        let mut acc = 0.0f64;
        let mut weight_sum = 0.0f64;
        for (k, sample) in input.iter().enumerate().take(last + 1).skip(first) {
            let d = k as f64 - centre;
            let x = std::f64::consts::PI * d * cutoff;
            let sinc = if x.abs() < 1e-9 { 1.0 } else { x.sin() / x };
            let window = 0.5 * (1.0 + (std::f64::consts::PI * d / half_width).cos());
            let w = sinc * window * cutoff;
            acc += *sample as f64 * w;
            weight_sum += w;
        }
        // Normalising by the kernel sum keeps unity gain at the edges where the kernel is cut short
        out.push(if weight_sum.abs() > 1e-9 {
            (acc / weight_sum) as f32
        } else {
            0.0
        });
    }
    out
}

pub fn rms(frame: &[f32]) -> f32 {
    if frame.is_empty() {
        return 0.0;
    }
    (frame.iter().map(|s| s * s).sum::<f32>() / frame.len() as f32).sqrt()
}

fn to_db(rms: f32) -> f32 {
    20.0 * rms.max(1e-6).log10()
}

/// Keeps only the spoken part of a recording.
///
/// Frames are classified against an adaptive noise floor (a low percentile of the recording's own frame
/// energies) so it works for both quiet and noisy rooms; `sensitivity` (0..=1) moves the margin above that
/// floor. Returns `None` when there is no speech at all, which avoids feeding silence to Whisper (it tends
/// to hallucinate text from it).
pub fn trim_to_speech(samples: &[f32], rate: u32, sensitivity: f32) -> Option<Vec<f32>> {
    let frame_len = (rate as usize / 50).max(1); // 20 ms
    let frames: Vec<f32> = samples.chunks(frame_len).map(|c| to_db(rms(c))).collect();
    if frames.len() < 5 {
        return None;
    }

    let mut sorted = frames.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let noise_floor = sorted[sorted.len() / 10];
    let loudest = sorted[sorted.len() - 1];

    // Higher sensitivity => smaller margin => quieter sounds count as speech
    let margin = 16.0 - 10.0 * sensitivity.clamp(0.0, 1.0);
    let threshold = (noise_floor + margin).max(-52.0);
    if loudest < threshold + 3.0 {
        return None;
    }

    let voiced: Vec<bool> = frames.iter().map(|db| *db > threshold).collect();
    // A run of at least 3 voiced frames (60 ms) is speech; isolated clicks are not
    let mut first = None;
    let mut last = None;
    let mut run = 0usize;
    for (i, v) in voiced.iter().enumerate() {
        if *v {
            run += 1;
            if run >= 3 {
                if first.is_none() {
                    first = Some(i + 1 - run);
                }
                last = Some(i);
            }
        } else {
            run = 0;
        }
    }
    let (first, last) = (first?, last?);

    let pad_before = 10; // 200 ms of lead-in keeps soft consonants at the start
    let pad_after = 15; // 300 ms tail so the last word is not clipped
    let start = first.saturating_sub(pad_before) * frame_len;
    let end = ((last + 1 + pad_after) * frame_len).min(samples.len());
    let spoken = &samples[start..end];
    if spoken.len() < rate as usize / 4 {
        return None;
    }

    let mut out = spoken.to_vec();
    // Quiet microphones: lift the level (bounded) so the model sees a healthy signal
    let peak = out.iter().fold(0.0f32, |m, s| m.max(s.abs()));
    if peak > 1e-4 && peak < 0.2 {
        let gain = (0.5 / peak).min(8.0);
        out.iter_mut().for_each(|s| *s = (*s * gain).clamp(-1.0, 1.0));
    }
    Some(out)
}

/// Removes non-speech annotations Whisper emits ("[BLANK_AUDIO]", "(música)"...) and tidies whitespace.
pub fn clean_transcript(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth_square = 0usize;
    let mut depth_round = 0usize;
    for ch in raw.chars() {
        match ch {
            '[' => depth_square += 1,
            ']' => depth_square = depth_square.saturating_sub(1),
            '(' if depth_square == 0 => depth_round += 1,
            ')' if depth_square == 0 && depth_round > 0 => depth_round -= 1,
            _ if depth_square == 0 && depth_round == 0 => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut cur = vec![i + 1];
        for (j, cb) in b.iter().enumerate() {
            let cost = if ca == cb { 0 } else { 1 };
            cur.push((prev[j] + cost).min(prev[j + 1] + 1).min(cur[j] + 1));
        }
        prev = cur;
    }
    prev[b.len()]
}

/// Snaps words that sound/spell almost like an entry of the user's dictionary (names, jargon, commands)
/// onto the exact dictionary spelling. Punctuation around a word is preserved.
pub fn apply_dictionary(text: &str, dictionary: &[String]) -> String {
    let words: Vec<&str> = dictionary
        .iter()
        .map(|w| w.trim())
        .filter(|w| !w.is_empty() && !w.contains(char::is_whitespace))
        .collect();
    if words.is_empty() {
        return text.to_string();
    }

    text.split(' ')
        .map(|token| {
            let core_start = token.find(|c: char| c.is_alphanumeric()).unwrap_or(token.len());
            let core_end = token
                .rfind(|c: char| c.is_alphanumeric())
                .map(|i| i + token[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1))
                .unwrap_or(core_start);
            if core_start >= core_end {
                return token.to_string();
            }
            let (lead, rest) = token.split_at(core_start);
            let (core, trail) = rest.split_at(core_end - core_start);
            let lowered = core.to_lowercase();
            let best = words
                .iter()
                .filter_map(|w| {
                    let wl = w.to_lowercase();
                    let max_dist = match wl.chars().count() {
                        0..=3 => 0,
                        4..=7 => 1,
                        _ => 2,
                    };
                    let d = levenshtein(&lowered, &wl);
                    (d <= max_dist).then_some((d, *w))
                })
                .min_by_key(|(d, _)| *d);
            match best {
                Some((_, word)) => format!("{lead}{word}{trail}"),
                None => token.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(rate: u32, hz: f32, secs: f32, amp: f32) -> Vec<f32> {
        (0..(rate as f32 * secs) as usize)
            .map(|i| amp * (2.0 * std::f32::consts::PI * hz * i as f32 / rate as f32).sin())
            .collect()
    }

    #[test]
    fn resample_changes_length_and_keeps_level() {
        let src = tone(48_000, 440.0, 1.0, 0.5);
        let out = resample(&src, 48_000, 16_000);
        assert!((out.len() as i64 - 16_000).abs() <= 1);
        let level = rms(&out[1000..15_000]);
        assert!((level - 0.5 / 2f32.sqrt()).abs() < 0.03, "rms {level}");
    }

    #[test]
    fn resample_removes_content_above_new_nyquist() {
        let src = tone(48_000, 12_000.0, 1.0, 0.5); // above 8 kHz: must not alias into the output
        let out = resample(&src, 48_000, 16_000);
        assert!(rms(&out[1000..15_000]) < 0.02);
    }

    #[test]
    fn vad_rejects_silence_and_keeps_speech() {
        let rate = 16_000;
        let silence = vec![0.0005f32; rate as usize * 2];
        assert!(trim_to_speech(&silence, rate, 0.5).is_none());

        let mut clip = vec![0.001f32; rate as usize];
        clip.extend(tone(rate, 300.0, 1.0, 0.3));
        clip.extend(vec![0.001f32; rate as usize]);
        let kept = trim_to_speech(&clip, rate, 0.5).expect("speech");
        assert!(kept.len() < clip.len());
        assert!(kept.len() > rate as usize); // the tone plus padding
    }

    #[test]
    fn transcript_cleaning() {
        assert_eq!(clean_transcript(" [BLANK_AUDIO] "), "");
        assert_eq!(clean_transcript("hola (música) mundo  [x]"), "hola mundo");
    }

    #[test]
    fn dictionary_snaps_near_matches() {
        let dict = vec!["Kubernetes".to_string(), "Tauri".to_string()];
        assert_eq!(
            apply_dictionary("abre kubernetis, con tauri.", &dict),
            "abre Kubernetes, con Tauri."
        );
        assert_eq!(apply_dictionary("nada que cambiar", &dict), "nada que cambiar");
    }
}
