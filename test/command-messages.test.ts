import { describe, expect, it } from "vitest";
import { readAcceptedCommand } from "../src/adapters/acquisition/commands.js";
import { literalRedaction } from "../src/adapters/acquisition/parse.js";
import { carriesSecret, withheldTextMarker } from "../src/http/secrets.js";

/**
 * What a command's message is published as, with and without the literal values
 * its import knew. Every case goes through the reader each command is read by,
 * so a value is hidden from what a caller sees rather than from a half-way text.
 */

function published(message: string, literals?: readonly string[], keys: readonly string[] = []) {
  return readAcceptedCommand(
    { id: 1, status: "queued", message },
    "sonarr",
    "command",
    (text) => carriesSecret(text, keys),
    literals === undefined ? undefined : literalRedaction(literals),
  ).message;
}

const folder = "Example Series";

describe("a command message that repeats a known literal", () => {
  for (const [name, literals, message, expected] of [
    ["bare", [folder], "Importing Example Series now", "Importing [redacted id] now"],
    [
      "more than once",
      [folder, "exdl-204"],
      "Example Series (exdl-204), Example Series",
      "[redacted id] ([redacted id]), [redacted id]",
    ],
    [
      "overlapping another",
      [folder, "Series S01E01"],
      "Importing Example Series S01E01 now",
      "Importing [redacted id] now",
    ],
    [
      "beside a letter or digit it does not continue",
      ["exdl2041", "2041exdl"],
      "id7exdl2041a, a2041exdl7",
      "id7[redacted id]a, a[redacted id]7",
    ],
    [
      "in a path with a space",
      [folder],
      "Failed in /downloads/Example Series/file.mkv today",
      "Failed in [redacted path] today",
    ],
    [
      "as a whole path",
      ["/downloads/Example Series", folder],
      "Moved (/downloads/Example Series) today",
      "Moved ([redacted path]) today",
    ],
    [
      "as the head of a path",
      [folder],
      "Failed on Example Series/file.mkv today",
      "Failed on [redacted path] today",
    ],
    [
      "in one path of two",
      [folder],
      "Moved /a/Example Series to /b/Other today",
      "Moved [redacted path] to [redacted path] today",
    ],
    [
      "in a link",
      [folder],
      "See https://example.invalid/Example Series/x?y=1 today",
      "See [redacted path] today",
    ],
    [
      "in a magnet link",
      ["Example.Series"],
      "Added magnet:?dn=Example.Series&tr=other-value today",
      "Added [redacted id] today",
    ],
    [
      "running into a magnet link",
      [folder],
      "Added Example Series-magnet:?dn=other-value today",
      "Added [redacted id]-[redacted] today",
    ],
    [
      "as the name of a credential",
      ["password"],
      "Refused password: value today",
      "Refused [redacted id] today",
    ],
    [
      "inside a credential's value",
      ["exdl-204"],
      "Refused token=a.exdl-204.b today",
      "Refused [redacted id] today",
    ],
    [
      "in the value after a repeated credential word",
      ["exdl-204"],
      "Refused password: password: a.exdl-204.b today",
      "Refused [redacted id] today",
    ],
    [
      "in a longer identifier",
      ["exdl-204"],
      "Added aaaaaaaaaaaa-exdl-204-bbbbbbbbbbbbbb today",
      "Added [redacted id] today",
    ],
    [
      "at the head of a longer identifier",
      [folder],
      "Added Example Series-ggggggggggggggggggggggggggggggg today",
      "Added [redacted id] today",
    ],
    [
      "ending a path before a longer identifier",
      ["/downloads/Example Series"],
      "Added /downloads/Example Series-ggggggggggggggggggggggggggggggg today",
      "Added [redacted path] today",
    ],
    [
      "in a path whose last part goes on",
      [folder],
      "Failed on /downloads/Example Series-private.mkv today",
      "Failed on [redacted path] today",
    ],
    [
      "that is a path whose last part goes on",
      ["/downloads/Example Series"],
      "Failed on /downloads/Example Series-private.mkv today",
      "Failed on [redacted path] today",
    ],
    [
      "beside its whole path whose last part goes on",
      [folder, "/downloads/Example Series"],
      "Failed on /downloads/Example Series-private.mkv today",
      "Failed on [redacted path] today",
    ],
    [
      "in a path that goes on past brackets",
      [folder],
      "Failed on /downloads/Example Series[1080p]-private.mkv, then stopped",
      "Failed on [redacted path], then stopped",
    ],
    [
      "in a path that goes on to an accent written apart",
      [folder],
      "Failed on /downloads/Example Series-cine\u0301 today",
      "Failed on [redacted path] today",
    ],
    [
      "before punctuation that ends a path",
      [folder],
      "Moved /downloads/Example Series, then stopped",
      "Moved [redacted path], then stopped",
    ],
    [
      "in a path that runs into another",
      [folder, "Other Folder"],
      "Moved /downloads/Example Series-Other Folder-private.mkv today",
      "Moved [redacted path] today",
    ],
    [
      "in a path that runs into a credential",
      [folder],
      "Refused /downloads/Example Series+token: value today",
      "Refused [redacted path] today",
    ],
    [
      "running into the name of a credential",
      ["01234567"],
      "Refused 01234567token=password: value today",
      "Refused [redacted id] today",
    ],
    [
      "with an ordinary suffix",
      ["Example Folder"],
      "Importing Example Folder-based files",
      "Importing [redacted id]-based files",
    ],
    [
      "in a long hexadecimal identifier",
      ["01234567"],
      "Added aaaaaa01234567aaaaaa today",
      "Added [redacted id] today",
    ],
    [
      "overlapping itself throughout",
      ["-_-_-_-_"],
      `Importing ${"-_".repeat(400)} now`,
      "Importing [redacted id] now",
    ],
    [
      "beside a letter of a script without case",
      ["示例剧集第一季全集"],
      "正在导入示例剧集第一季全集完成",
      "正在导入[redacted id]完成",
    ],
    [
      "ending in an accent written apart",
      ["Example Cine\u0301"],
      "Importing Example Cine\u0301 now",
      "Importing [redacted id] now",
    ],
    [
      "that is long enough only as reported",
      ["My  Show"],
      "Importing My  Show now",
      "Importing [redacted id] now",
    ],
    [
      "split by hidden characters and spacing",
      ["Example  Series "],
      "Importing Exam\u200bple \t Series now",
      "Importing [redacted id] now",
    ],
  ] as const) {
    it(`hides one ${name}`, () => {
      expect(published(message, literals)).toBe(expected);
    });
  }

  for (const [name, literals, message] of [
    ["ordinary words", [folder, "exdl-204"], "Imported 3 of 4 files,  see log\tfor /a/path"],
    ["a folder with a common name", ["complete", "Downloads"], "Import is complete: 2 downloads"],
    ["a literal of seven characters", ["exdl-20"], "Importing exdl-20 now"],
    ["a longer word", ["complete-x"], "Folder incomplete-x and complete-xy"],
    ["a longer word with an accent", ["Example Ciné"], "Importing Example Cinéma now"],
    ["a longer word of another script", ["Пример Кино"], "Importing Пример Кинотеатр now"],
    ["a longer word past the basic plane", ["Example 𐐨"], "Importing Example 𐐨𐐩 now"],
    ["a last letter accented apart", ["Example Cafe"], "Importing Example Cafe\u0301 now"],
    [
      "a longer word with an accent written apart",
      ["Example Cine\u0301"],
      "Importing Example Cine\u0301ma now",
    ],
    [
      "a letter without case accented apart",
      ["とてもたのしいことは"],
      "とてもたのしいことは\u3099",
    ],
    ["a word begun with an accent apart", ["cole Example"], "Importing E\u0301cole Example now"],
    ["a word begun in titlecase", ["ungla Example"], "Importing \u01c5ungla Example now"],
    ["a word ended in titlecase", ["Example D"], "Importing Example D\u01c5 now"],
    ["a longer number", ["Season 1"], "Importing Season 10 now"],
    ["a longer number in other digits", ["Season ١"], "Importing Season ١٠ now"],
    ["a literal padded to eight characters", [" exdl-20 "], "Importing exdl-20 now"],
    ["a literal of nothing visible", ["\u200b".repeat(8)], "Importing exdl-204 now"],
    ["the literal in another case", [folder], "Importing example series now"],
    ["no literals", [], "Importing Example Series now"],
  ] as const) {
    it(`leaves ${name} as it was`, () => {
      expect(literalRedaction(literals)(message)).toBe(message);
      expect(published(message, literals)).toBe(published(message));
    });
  }

  it("hides the value after a repeated credential word where it repeats no literal", () => {
    const message = "Refused password: password: value today";
    for (const literals of [undefined, [folder]]) {
      expect(published(message, literals)).toBe("Refused [redacted] today");
    }
  });

  it("is still withheld whole where it quotes a configured key the literal is part of", () => {
    const key = "Example Series key";
    expect(published(`Importing ${key} now`, [folder], [key])).toBe(withheldTextMarker);
  });
});
