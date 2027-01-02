import {
  VoiceLiveScreenFailureSchema,
  type VoiceLiveScreenFailure,
} from "@getpaseo/protocol/messages";

/** Error text, function names and paths can contain speech, agent names or workspace data. */
export function screenException(
  stage: VoiceLiveScreenFailure["stage"],
  error: unknown,
): VoiceLiveScreenFailure {
  if (!(error instanceof Error)) return { stage, error: "NonError" };
  const errorType = VoiceLiveScreenFailureSchema.shape.error.safeParse(error.name);
  const failure: VoiceLiveScreenFailure = {
    stage,
    error: errorType.success ? errorType.data : "Error",
  };
  if (/is not a function/i.test(error.message)) {
    failure.reason = "not a function";
    failure.method = VoiceLiveScreenFailureSchema.shape.method
      .unwrap()
      .options.find((method) => error.message.includes(`.${method}`));
  } else if (/cannot read propert|is not an object/i.test(error.message)) {
    failure.reason = "invalid property access";
  } else if (/timed? ?out/i.test(error.message)) {
    failure.reason = "timeout";
  } else if (/not connected|disconnected|offline/i.test(error.message)) {
    failure.reason = "disconnected";
  }
  // In release Hermes frames the column is the bundle bytecode offset.
  const frame = error.stack?.match(/^\s*at [^\n]*:(\d{1,9}):(\d{1,9})\)?$/m);
  if (frame) {
    failure.line = Number(frame[1]);
    failure.column = Number(frame[2]);
  }
  return failure;
}
