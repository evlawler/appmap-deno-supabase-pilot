export type * from './types.ts';
export { Recording, formatValue, VALUE_SIZE_CAP, type CallToken } from './recording.ts';
export { startRecording, stopRecording, activeRecording } from './session.ts';
export { setUrlRedactor } from './fetchPatch.ts';
export { redactUrl, supabaseRedactor } from './redact.ts';
export {
  instrument,
  instrumentComponent,
  instrumentHook,
  instrumentHandler,
  autoInstrument,
} from './instrument.ts';
export {
  installInteractionRecorder,
  COLLECTOR_PATH,
  type InteractionRecorderOptions,
} from './interactionRecording.ts';
// entry point: this module must stay loadable in a browser bundle.
