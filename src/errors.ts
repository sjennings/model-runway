export type CliErrorCode = "VALIDATION_ERROR" | "RUNTIME_ERROR";

export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly hints: readonly string[];

  constructor(
    message: string,
    code: CliErrorCode = "VALIDATION_ERROR",
    hints: readonly string[] = [],
  ) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.hints = hints;
  }
}

export function formatCliError(error: CliError): string {
  const lines = [`error [${error.code}]: ${error.message}`];
  for (const hint of error.hints) {
    lines.push(`  hint: ${hint}`);
  }
  return `${lines.join("\n")}\n`;
}
