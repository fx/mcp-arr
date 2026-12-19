export declare function createSanitizer(
  screen: (value: unknown, location: string, ...rest: never[]) => void,
  fail: (message: string) => never,
  /** The application the body is recorded from; with none, no listed word is kept. */
  application: string | undefined,
  /** The route the body answers, which decides what a record at its top holds. */
  route?: string,
): {
  readonly sanitize: (value: unknown) => unknown;
  readonly replacements: ReadonlyMap<string, string>;
  readonly keyReplacements: ReadonlyMap<string, string>;
};
