import { configureSync, resetSync } from "@logtape/logtape";
import { createLogRecorder } from "@logtape/testing/recorder";

/** Call at the top of a test file (or a describe) that asserts on logs; the recorder starts empty in each test. */
export function recordLogs() {
  const recorder = createLogRecorder();

  beforeEach(() => {
    recorder.clear();
    configureSync({
      reset: true,
      sinks: { recorder: recorder.sink },
      loggers: [
        { category: "szumrak", sinks: ["recorder"] },
        { category: ["logtape", "meta"], sinks: [] }
      ]
    });
  });

  afterEach(() => {
    resetSync();
  });

  return recorder;
}
