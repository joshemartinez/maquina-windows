/** Insertable streams (Chromium): the frames of a camera or screen track as a readable stream */
declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack });
  readonly readable: ReadableStream<VideoFrame>;
}
