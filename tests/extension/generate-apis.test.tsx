import { expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import GenerateApis from "../../extension-src/entrypoints/popup/GenerateApis.tsx";
import * as i18n from "../../extension-src/i18n.ts";

test("an enabled API prompt works before memory loads", () => {
  const translate = spyOn(i18n, "t").mockImplementation(key => key);
  try {
    const html = renderToStaticMarkup(<GenerateApis />);
    expect(html).toContain('aria-label="apiPromptSites"');
    expect(html).toContain(">apiPromptCopy</button>");
    expect(html).not.toContain("disabled");
    expect(html).not.toContain("generate-api-row");
  } finally {
    translate.mockRestore();
  }
});
