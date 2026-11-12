export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): any;
  clearTimeout(id: any): void;
  sleep(ms: number): Promise<void>;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  setTimeout(callback: () => void, ms: number): any {
    return setTimeout(callback, ms);
  }

  clearTimeout(id: any): void {
    clearTimeout(id);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export class FakeClock implements Clock {
  private currentTime: number;
  private timers: Array<{ id: number; due: number; callback: () => void }> = [];
  private nextId = 1;

  constructor(startTime = 1000000) {
    this.currentTime = startTime;
  }

  now(): number {
    return this.currentTime;
  }

  setTimeout(callback: () => void, ms: number): any {
    const id = this.nextId++;
    this.timers.push({ id, due: this.currentTime + ms, callback });
    this.timers.sort((a, b) => a.due - b.due);
    return id;
  }

  clearTimeout(id: any): void {
    this.timers = this.timers.filter((t) => t.id !== id);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.setTimeout(resolve, ms);
    });
  }

  advance(ms: number): void {
    const target = this.currentTime + ms;
    while (this.timers.length > 0 && this.timers[0].due <= target) {
      const next = this.timers.shift()!;
      this.currentTime = next.due;
      next.callback();
    }
    this.currentTime = target;
  }

  async advanceAsync(ms: number): Promise<void> {
    const target = this.currentTime + ms;
    while (true) {
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      if (this.timers.length > 0 && this.timers[0].due <= target) {
        const next = this.timers.shift()!;
        this.currentTime = next.due;
        next.callback();
      } else {
        break;
      }
    }
    this.currentTime = target;
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  }
}
