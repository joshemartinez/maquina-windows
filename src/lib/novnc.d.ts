declare module "@novnc/novnc" {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, transport: string | object);
    resizeSession: boolean;
    scaleViewport: boolean;
    background: string;
    disconnect(): void;
  }
}
