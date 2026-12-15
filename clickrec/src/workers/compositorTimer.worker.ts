export type TimerWorkerRequest =
  | { type: 'start'; fps?: number }
  | { type: 'stop' };

export interface TimerWorkerResponse {
  type: 'tick';
  timestamp: number;
}

export type CompositorTimerRequest = TimerWorkerRequest;
export type CompositorTimerTick = TimerWorkerResponse;

const DEFAULT_FPS = 30;
const MIN_FPS = 1;
const MAX_FPS = 120;

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

let timerId: number | null = null;

function clearCurrentTimer(): void {
  if (timerId !== null) {
    workerScope.clearInterval(timerId);
    timerId = null;
  }
}

function startTimer(fps?: number): void {
  clearCurrentTimer();
  const safeFps =
    typeof fps === 'number' && Number.isFinite(fps)
      ? Math.min(MAX_FPS, Math.max(MIN_FPS, fps))
      : DEFAULT_FPS;
  const intervalMs = Math.max(1, Math.round(1000 / safeFps));

  timerId = workerScope.setInterval(() => {
    const tick: CompositorTimerTick = {
      type: 'tick',
      timestamp: performance.now(),
    };
    workerScope.postMessage(tick);
  }, intervalMs);
}

workerScope.addEventListener('message', (event: MessageEvent<CompositorTimerRequest>) => {
  const message = event.data;
  if (!message || typeof message !== 'object') {
    return;
  }

  if (message.type === 'start') {
    startTimer(message.fps);
  } else if (message.type === 'stop') {
    clearCurrentTimer();
  }
});
