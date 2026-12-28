import { describe, expect, it } from "vite-plus/test";

import { SUPPORTED_LOCALES } from "../../i18n/locale";
import { loadPhraseCatalog, translatePhrase } from "../../i18n/phrases";
import { cloudVoiceBilling, parserNotes, speechNotes } from "./jarvis2SettingsCopy";

describe("Jarvis settings", () => {
  it.each(SUPPORTED_LOCALES.filter((locale) => locale !== "en"))(
    "translates consent, costs and model details in %s without dropping values",
    async (locale) => {
      await loadPhraseCatalog(locale);
      for (const key of [
        ...Object.values(speechNotes),
        ...Object.values(parserNotes),
        cloudVoiceBilling,
        "Use classic Persi Jarvis",
        "Enable classic controls",
        "When you make a request, screenshots or audio may go to {recipients}. A new provider requires approval again.",
        "Only used for {service}. Persi never switches providers automatically.",
        "Estimated this month: ${amount} ({count} calls).",
        "{shortcut} starts or stops listening from any app.",
      ]) {
        const phrase = translatePhrase(locale, key);
        expect(phrase).not.toBe(key);
        expect(phrase.match(/\{\w+\}/g)?.sort()).toEqual(key.match(/\{\w+\}/g)?.sort());
      }
    },
  );
});
