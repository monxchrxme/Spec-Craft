import test from "node:test";
import assert from "node:assert/strict";
import {
  formulaSettings,
  pageMargins,
  templateStyle,
} from "../public/document-style.js";
import { readTemplates, importTemplates } from "../public/templates.js";

test("old and styled templates with the same body survive backup and repeat restore", async () => {
  const items = new Map();
  const storage = {
    read: async ({ prefix }) => new Map([...items]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => [key, { value }])),
  };
  const restore = async (records) => {
    const changes = importTemplates(records, await readTemplates(storage));
    for (const [key, value] of changes) items.set(key, value);
    return changes.size;
  };
  const base = { label: "Отчёт", body: "# {{Название}}" };
  const styled = {
    ...base,
    defaults: { Название: "Пример", Лишнее: "удалено" },
    style: {
      pdfOrientation: "landscape",
      pdfMarginLeft: 25,
      accentHeadings: true,
    },
  };
  assert.equal(await restore([base, styled]), 2);
  const exported = JSON.parse(JSON.stringify(await readTemplates(storage)));
  items.clear();
  assert.equal(await restore(exported), 2);
  assert.equal(await restore(exported), 0);
  const restored = (await readTemplates(storage)).find((t) => t.style);
  assert.deepEqual(restored.style, styled.style);
  assert.deepEqual(restored.defaults, { Название: "Пример" });
});

test("template style imports only supported values and legacy margins retain exact size", () => {
  const style = templateStyle({
    font: ["serif"],
    pdfPageNumbers: false,
    pdfOrientation: "strange",
    pdfMarginRight: 50,
    pdfMarginLeft: 25,
    pdfMarginBottom: 5,
    pdfSpacerHeight: 0,
    unknown: "ignore",
  });
  assert.deepEqual(style, {
    pdfPageNumbers: false,
    pdfMarginLeft: 25,
    pdfMarginBottom: 5,
    pdfSpacerHeight: 0,
  });
  assert.deepEqual(pageMargins(style), [
    (25 * 72) / 25.4,
    38,
    38,
    (5 * 72) / 25.4,
  ]);
  assert.deepEqual(pageMargins({}), [38, 38, 38, 38]);
});

test("formula scales and zero spacing survive template import and default independently", () => {
  const style = templateStyle({
    formulaInlineSize: 85,
    formulaDisplaySize: 160,
    formulaSpaceBefore: 0,
    formulaSpaceAfter: 64,
  });
  assert.deepEqual(formulaSettings(style), {
    formulaInlineSize: 85,
    formulaDisplaySize: 160,
    formulaSpaceBefore: 0,
    formulaSpaceAfter: 64,
  });
  assert.deepEqual(
    formulaSettings({ formulaInlineSize: -5, formulaSpaceAfter: 0 }),
    {
      formulaInlineSize: 100,
      formulaDisplaySize: 115,
      formulaSpaceBefore: 12,
      formulaSpaceAfter: 0,
    },
  );
});
