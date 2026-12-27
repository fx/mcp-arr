import { createToolError, type ToolError } from "./errors.js";
import type { OperationInvocation } from "./operations.js";

/**
 * What only the application's operator can put right before an import can run:
 * a full disk, or something the application's answers leave out.
 */
export const operatorRemediations = {
  space: "The application's operator has to make enough room available at the destination.",
  unstatedSpace: "The application's operator has to check the disk space the application reports.",
  size: "The application's operator has to check these files in the application.",
  folder: "The application's operator has to check the folder of that title in the application.",
  tracks: "The application's operator has to check that album in the application.",
} as const;

/** Refuses an import that waits for the application's operator, whom its hint names. */
export function operatorConflict(
  invocation: Pick<OperationInvocation, "application">,
  need: keyof typeof operatorRemediations,
  message: string,
): ToolError {
  return {
    ...createToolError({
      code: "conflict",
      message: `${invocation.application}: ${message}`,
      application: invocation.application,
      remediation: operatorRemediations[need],
    }),
    recoverable: false,
  };
}
