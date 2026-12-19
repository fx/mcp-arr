import { maxTitleLength, safeText } from "../../adapters/activity/parse.js";
import { publishableText } from "../../http/secrets.js";
import type { MediaContext } from "./context.js";

/**
 * Upstream text, as a `media` result may carry it, or `undefined` where
 * nothing publishable is left: the shared upstream-text sanitizer, with the
 * configured API keys taken out on both sides of it, as
 * {@link publishableText} describes.
 */
export function publishedText(context: MediaContext, value: string): string | undefined {
  return publishableText(value, context.registry.withholdSecrets, (text) =>
    safeText(text, maxTitleLength),
  );
}
