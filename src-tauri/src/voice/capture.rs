//! Microphone capture. A cpal stream is not `Send` on every platform, so it lives on its own thread and is
//! driven through a command channel.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, SizedSample, Stream, StreamConfig};
use parking_lot::Mutex;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

pub type LevelCallback = Arc<dyn Fn(f32) + Send + Sync>;

pub struct Captured {
    /// Mono samples at `sample_rate`.
    pub samples: Vec<f32>,
    pub sample_rate: u32,
    /// The recording hit the maximum length and the rest was dropped.
    pub truncated: bool,
}

enum Command {
    Start {
        device: String,
        max_seconds: u32,
        on_level: LevelCallback,
        reply: Sender<Result<(), String>>,
    },
    Stop {
        reply: Sender<Option<Captured>>,
    },
}

pub struct Recorder {
    tx: Mutex<Sender<Command>>,
}

struct Buffer {
    samples: Vec<f32>,
    max_samples: usize,
    truncated: bool,
}

struct Active {
    stream: Stream,
    buffer: Arc<Mutex<Buffer>>,
    sample_rate: u32,
}

impl Recorder {
    pub fn spawn() -> Self {
        let (tx, rx) = mpsc::channel();
        thread::Builder::new()
            .name("voice-capture".into())
            .spawn(move || worker(rx))
            .expect("spawn capture thread");
        Self { tx: Mutex::new(tx) }
    }

    pub fn start(&self, device: &str, max_seconds: u32, on_level: LevelCallback) -> Result<(), String> {
        let (reply, answer) = mpsc::channel();
        self.tx
            .lock()
            .send(Command::Start {
                device: device.to_string(),
                max_seconds,
                on_level,
                reply,
            })
            .map_err(|_| "El hilo de captura de audio no está disponible".to_string())?;
        answer
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| "Tiempo de espera agotado abriendo el micrófono".to_string())?
    }

    /// Stops capturing and returns what was recorded (None if nothing was running).
    pub fn stop(&self) -> Option<Captured> {
        let (reply, answer) = mpsc::channel();
        self.tx.lock().send(Command::Stop { reply }).ok()?;
        answer.recv_timeout(Duration::from_secs(5)).ok().flatten()
    }
}

fn worker(rx: Receiver<Command>) {
    let mut active: Option<Active> = None;
    while let Ok(command) = rx.recv() {
        match command {
            Command::Start {
                device,
                max_seconds,
                on_level,
                reply,
            } => {
                active = None; // a previous stream, if any, is closed first
                let result = open(&device, max_seconds, on_level).map(|a| {
                    active = Some(a);
                });
                let _ = reply.send(result);
            }
            Command::Stop { reply } => {
                let captured = active.take().map(|a| {
                    let Active {
                        stream,
                        buffer,
                        sample_rate,
                    } = a;
                    drop(stream); // stop the callback before taking the data
                    let mut buf = buffer.lock();
                    Captured {
                        samples: std::mem::take(&mut buf.samples),
                        sample_rate,
                        truncated: buf.truncated,
                    }
                });
                let _ = reply.send(captured);
            }
        }
    }
}

pub fn list_input_devices() -> Vec<String> {
    let host = cpal::default_host();
    host.input_devices()
        .map(|devices| devices.filter_map(|d| d.name().ok()).collect())
        .unwrap_or_default()
}

pub fn default_input_name() -> Option<String> {
    cpal::default_host()
        .default_input_device()
        .and_then(|d| d.name().ok())
}

fn open(device_name: &str, max_seconds: u32, on_level: LevelCallback) -> Result<Active, String> {
    let host = cpal::default_host();
    let device = if device_name.trim().is_empty() {
        host.default_input_device()
    } else {
        host.input_devices()
            .ok()
            .and_then(|mut it| it.find(|d| d.name().map(|n| n == device_name).unwrap_or(false)))
            // The chosen microphone may have been unplugged: fall back instead of failing
            .or_else(|| host.default_input_device())
    }
    .ok_or_else(|| "No se encontró ningún micrófono".to_string())?;

    let supported = device
        .default_input_config()
        .map_err(|e| format!("No se pudo leer la configuración del micrófono: {e}"))?;
    let sample_rate = supported.sample_rate().0;
    let channels = supported.channels() as usize;
    let format = supported.sample_format();
    let config: StreamConfig = supported.into();

    let buffer = Arc::new(Mutex::new(Buffer {
        samples: Vec::with_capacity(sample_rate as usize * 10),
        max_samples: sample_rate as usize * max_seconds.max(1) as usize,
        truncated: false,
    }));

    let stream = match format {
        SampleFormat::F32 => build::<f32>(&device, &config, channels, buffer.clone(), on_level),
        SampleFormat::I16 => build::<i16>(&device, &config, channels, buffer.clone(), on_level),
        SampleFormat::U16 => build::<u16>(&device, &config, channels, buffer.clone(), on_level),
        SampleFormat::I32 => build::<i32>(&device, &config, channels, buffer.clone(), on_level),
        other => return Err(format!("Formato de audio no soportado: {other:?}")),
    }
    .map_err(|e| format!("No se pudo abrir el micrófono: {e}"))?;

    stream
        .play()
        .map_err(|e| format!("No se pudo iniciar la captura: {e}"))?;

    Ok(Active {
        stream,
        buffer,
        sample_rate,
    })
}

fn build<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    channels: usize,
    buffer: Arc<Mutex<Buffer>>,
    on_level: LevelCallback,
) -> Result<Stream, cpal::BuildStreamError>
where
    T: SizedSample,
    f32: cpal::FromSample<T>,
{
    let mut last_level = Instant::now();
    let channels = channels.max(1);
    device.build_input_stream(
        config,
        move |data: &[T], _| {
            let mut energy = 0.0f32;
            let mut frames = 0usize;
            {
                let mut buf = buffer.lock();
                for frame in data.chunks(channels) {
                    let mono = frame.iter().map(|s| s.to_sample::<f32>()).sum::<f32>() / channels as f32;
                    energy += mono * mono;
                    frames += 1;
                    if buf.samples.len() < buf.max_samples {
                        buf.samples.push(mono);
                    } else {
                        buf.truncated = true;
                    }
                }
            }
            if frames > 0 && last_level.elapsed() >= Duration::from_millis(33) {
                last_level = Instant::now();
                on_level((energy / frames as f32).sqrt());
            }
        },
        |err| eprintln!("[voice] error de captura de audio: {err}"),
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Opens the real default microphone for a few seconds and reports what it hears. Hardware dependent, so it
    /// only runs on request: `cargo test --lib hears_the_default_microphone -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn hears_the_default_microphone() {
        let recorder = Recorder::spawn();
        recorder.start("", 30, Arc::new(|_| {})).expect("open microphone");
        thread::sleep(Duration::from_secs(5));
        let captured = recorder.stop().expect("recording");
        let rms = super::super::dsp::rms(&captured.samples);
        let peak = captured.samples.iter().fold(0.0f32, |m, s| m.max(s.abs()));
        println!(
            "rate={} samples={} secs={:.1} rms={rms:.5} peak={peak:.4} default={:?}",
            captured.sample_rate,
            captured.samples.len(),
            captured.samples.len() as f32 / captured.sample_rate as f32,
            default_input_name()
        );
        assert!(captured.samples.len() > captured.sample_rate as usize * 4);
    }

    #[test]
    #[ignore]
    fn probe_every_input_device() {
        for name in list_input_devices() {
            let recorder = Recorder::spawn();
            match recorder.start(&name, 30, Arc::new(|_| {})) {
                Ok(()) => {
                    thread::sleep(Duration::from_secs(4));
                    let c = recorder.stop().expect("recording");
                    let peak = c.samples.iter().fold(0.0f32, |m, s| m.max(s.abs()));
                    println!("DEVICE {name:?}: rate={} peak={peak:.4}", c.sample_rate);
                }
                Err(e) => println!("DEVICE {name:?}: error {e}"),
            }
        }
    }
}
