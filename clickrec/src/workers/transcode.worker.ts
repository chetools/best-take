import {
  closeIntermediateToMp4,
  type CloseResult,
} from '../combined/transcode';

export interface TranscodeWorkerRequest {
  type: 'CLOSE_WHOLE';
  requestId: string;
  intermediate: Blob;
  expectedDurationSec: number;
  takeId?: string;
}

export type TranscodeWorkerResponse =
  | {
      type: 'TRANSCODE_RESULT';
      requestId: string;
      result: CloseResult;
    }
  | {
      type: 'TRANSCODE_ERROR';
      requestId: string;
      error: string;
    };

self.addEventListener('message', (event: MessageEvent<TranscodeWorkerRequest>) => {
  const msg = event.data;
  void closeIntermediateToMp4(msg.intermediate, msg.expectedDurationSec, msg.takeId)
    .then((result) => {
      self.postMessage({
        type: 'TRANSCODE_RESULT',
        requestId: msg.requestId,
        result,
      } satisfies TranscodeWorkerResponse);
    })
    .catch((err: unknown) => {
      self.postMessage({
        type: 'TRANSCODE_ERROR',
        requestId: msg.requestId,
        error: err instanceof Error ? err.message : String(err),
      } satisfies TranscodeWorkerResponse);
    });
});
