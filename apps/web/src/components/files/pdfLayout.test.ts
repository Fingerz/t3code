import { describe, expect, it } from "vite-plus/test";
import {
  currentPdfPage,
  foldPdfPageText,
  pdfFindIncludes,
  pdfFindMatchRuns,
  pdfPageOffsets,
  pdfPageScrollTop,
  visiblePdfPages,
} from "./pdfLayout";

describe("mixed-height page layout", () => {
  // A short banner page, a letter page, then a page half as tall as it is wide.
  const ratios = [140 / 612, 792 / 612, 306 / 612];
  const width = 612;
  const offsets = pdfPageOffsets(ratios, width);

  it("stacks pages with a gap before, between, and after them", () => {
    expect(offsets).toEqual([16, 172, 980, 1302]);
  });

  it("jumps to each page so that page becomes current", () => {
    for (const index of [0, 1, 2])
      expect(currentPdfPage(offsets, 3, pdfPageScrollTop(offsets, index))).toBe(index);
    expect(pdfPageScrollTop(offsets, 7)).toBe(0);
    // Measured pages can come in shorter than estimated, leaving the scroll offset past the end.
    expect(currentPdfPage(offsets, 3, offsets[3]!)).toBe(2);
  });

  it("mounts pages within a viewport above and two below", () => {
    const indexes = (scrollTop: number, height: number) =>
      visiblePdfPages(ratios, offsets, scrollTop, height).map((page) => page.index);
    expect(indexes(0, 100)).toEqual([0, 1]);
    // Both edges are inclusive. Move one pixel past the first page to unmount it.
    expect(indexes(272, 100)).toEqual([0, 1]);
    expect(indexes(273, 100)).toEqual([1]);
    expect(indexes(680, 100)).toEqual([1, 2]);
    expect(indexes(2000, 100)).toEqual([]);
    expect(indexes(1100, 100)).toEqual([2]);
    expect(indexes(1100, 900)).toEqual([1, 2]);
    // Page 2 starts 180px (1.8 viewports) below the visible bottom of 800.
    expect(indexes(700, 100)).toEqual([1, 2]);
    expect(visiblePdfPages(ratios, offsets, 0, 100)[0]).toEqual({ index: 0, ratio: ratios[0] });
  });
});

describe("pdfFindMatchRuns", () => {
  it("marks non-overlapping matches across empty spans without crossing whitespace", () => {
    expect(pdfFindMatchRuns(["a", "", "A", "a"], "aa")).toEqual([true, false, true, false]);
    expect(pdfFindMatchRuns(["\tA", "a   a", "\na", "a"], "AA")).toEqual([true, true, true, true]);
    expect(pdfFindMatchRuns(["A", " ", "a"], "aa")).toEqual([false, false, false]);
    expect(pdfFindMatchRuns(["ab-", "\n", "cd"], "abcd")).toEqual([true, false, true]);
  });

  it("highlights every run a match spans when a word is split across spans", () => {
    expect(pdfFindMatchRuns(["Quarter", "ly outlook", " for Q3"], "quarterly OUTLOOK")).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("finds the same pages the highlights do", () => {
    const page = foldPdfPageText("Q3 quarterly\noutlook ahead, the quar-\nterly report");
    expect(pdfFindIncludes(page, "Quarterly  OUTLOOK")).toBe(true);
    expect(pdfFindIncludes(page, "quarterly report")).toBe(true);
    expect(pdfFindIncludes(page, "bud-get")).toBe(false);
    expect(pdfFindIncludes(page, " ")).toBe(false);
    expect(pdfFindIncludes(foldPdfPageText("Q3 Quarterly\noutlook"), "QUARTERLY")).toBe(true);

    expect(pdfFindIncludes(foldPdfPageText("Milk: ½ cup"), "1/2 cup")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("1/4 cup"), "¼ cup")).toBe(true);
    expect(pdfFindMatchRuns(["¾", " cup", " flour"], "3/4 cup")).toEqual([true, true, false]);

    expect(pdfFindIncludes(foldPdfPageText("ΟΣ"), "οσ")).toBe(true);
    expect(pdfFindMatchRuns(["Ο", "Σ"], "ΟΣ")).toEqual([true, true]);
  });

  it("finds fullwidth codes and pasted ligatures without folding superscripts", () => {
    expect(pdfFindIncludes(foldPdfPageText("Part ＸＲ１０７"), "xr107")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("XR107"), "ｘｒ１０７")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("office"), "oﬃce")).toBe(true);
    expect(pdfFindMatchRuns(["an ", "oﬃ", "ce", " job"], "office")).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(pdfFindMatchRuns(["Ｃａｆｅ", "\u0301", " noir"], "café")).toEqual([true, true, false]);
    expect(pdfFindIncludes(foldPdfPageText("10²"), "102")).toBe(false);
  });

  it("finds a typeset hyphen typed as a plain one, as pdf.js does", () => {
    expect(pdfFindIncludes(foldPdfPageText("COVID\u201019 cases rose"), "covid-19 cases")).toBe(
      true,
    );
    expect(pdfFindMatchRuns(["the post\u2010", "war years"], "post-war")).toEqual([true, true]);
    expect(pdfFindIncludes(foldPdfPageText("Wi\u2011Fi only"), "wi-fi")).toBe(true);
  });

  it("finds a Turkish dotted capital I typed as a plain i", () => {
    expect(pdfFindIncludes(foldPdfPageText("İSTANBUL Şubesi"), "istanbul")).toBe(true);
    expect(pdfFindMatchRuns(["Merkez: ", "İzmir"], "izmir")).toEqual([false, true]);
    expect(pdfFindIncludes(foldPdfPageText("İzmir"), "İZMİR")).toBe(true);
    expect(pdfFindMatchRuns(["I", "\u0307STANBUL"], "İSTANBUL")).toEqual([true, true]);
    expect(pdfFindMatchRuns(["I", "\u0307", "STANBUL"], "İSTANBUL")).toEqual([true, true, true]);
    expect(pdfFindMatchRuns(["I", "\u0307", "\u0307"], "i")).toEqual([true, true, false]);
    expect(pdfFindMatchRuns(["İ", "\u0307"], "i")).toEqual([true, false]);
    expect(pdfFindMatchRuns(["I", "\u0307", "\u0301", "x"], "íx")).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it("finds and highlights an accent stored apart from its letter", () => {
    expect(pdfFindIncludes(foldPdfPageText("Cafe\u0301 au lait"), "caf\u00e9")).toBe(true);
    expect(pdfFindMatchRuns(["Cafe", "\u0301 au lait"], "caf\u00e9")).toEqual([true, true]);
    expect(pdfFindMatchRuns(["Cafe", "\u0301"], "cafe")).toEqual([false, false]);
    // NFC swaps the shadda and the fatha; neither joins the letter the match ends on.
    expect(pdfFindMatchRuns(["مد\u0651", "\u064e النص"], "مد")).toEqual([true, false]);
    // Capital iota takes only the diaeresis; lowercase iota takes the acute too.
    expect(pdfFindIncludes(foldPdfPageText("ΜΑΙ\u0308\u0301ΟΥ"), "μα\u0390ου")).toBe(true);
    expect(pdfFindMatchRuns(["ΜΑΙ", "\u0308", "\u0301ΟΥ"], "μαι\u0308\u0301ου")).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("joins Chinese and Japanese words wrapped across lines without a space", () => {
    expect(pdfFindIncludes(foldPdfPageText("季度\n报告"), "季度报告")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("四半期\nレポート"), "四半期レポート")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("季度 报告"), "季度报告")).toBe(false);
    expect(pdfFindIncludes(foldPdfPageText("人々\nの暮らし"), "人々の暮らし")).toBe(true);
    expect(pdfFindMatchRuns(["前文", "季度", "\n", "报告"], "季度报告")).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });

  it("keeps line-end hyphens in names like Wi-Fi and COVID-19", () => {
    expect(pdfFindIncludes(foldPdfPageText("Wi-\nFi"), "wi-fi")).toBe(true);
    expect(pdfFindMatchRuns(["Wi-", "\n", "Fi"], "Wi-Fi")).toEqual([true, false, true]);
    const page = foldPdfPageText("cases of COVID-\n19 rose in 2020-\n2021");
    expect(pdfFindIncludes(page, "COVID-19")).toBe(true);
    expect(pdfFindIncludes(page, "2020-2021")).toBe(true);
    expect(pdfFindIncludes(page, "COVID- 19")).toBe(false);
    expect(pdfFindMatchRuns(["see GPT-", "\n", "4 here"], "gpt-4")).toEqual([true, false, true]);
    expect(pdfFindIncludes(foldPdfPageText("a list -\nitem"), "list - item")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("COVID-\n\n19"), "COVID-19")).toBe(false);
    expect(pdfFindMatchRuns(["COVID-", "\n", "\n", "19"], "covid-19")).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("foo-\n-\nbar"), "foo--bar")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("foo-\n-\nbar"), "- bar")).toBe(false);
  });

  it("drops soft hyphens inside words and joins words wrapped on a soft hyphen", () => {
    expect(pdfFindIncludes(foldPdfPageText("quar\u00ad\nterly report"), "quarterly report")).toBe(
      true,
    );
    expect(pdfFindIncludes(foldPdfPageText("quar\u00ad\nterly report"), "quar-terly")).toBe(false);
    expect(pdfFindMatchRuns(["quar\u00ad", "\n", "terly"], "quarterly")).toEqual([
      true,
      false,
      true,
    ]);
    expect(pdfFindMatchRuns(["quar", "\u00ad", "\n", "terly"], "quarterly")).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("auto\u00admatic"), "automatic")).toBe(true);
    expect(pdfFindMatchRuns(["auto", "\u00ad", "matic"], "automatic")).toEqual([true, false, true]);
    expect(pdfFindIncludes(foldPdfPageText("Type\u00ad\nScript"), "typescript")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("Type\u00ad\nScript"), "type-script")).toBe(false);
    expect(pdfFindMatchRuns(["Type\u00ad", "\n", "Script"], "typescript")).toEqual([
      true,
      false,
      true,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("quar\u00ad\n\nterly"), "quarterly")).toBe(false);
    expect(pdfFindIncludes(foldPdfPageText("quar\u00ad\n\nterly"), "quar terly")).toBe(true);
    expect(pdfFindMatchRuns(["quar\u00ad", "\n", "\n", "terly"], "quarterly")).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("quar \u00ad\nterly"), "quarterly")).toBe(false);
    expect(pdfFindIncludes(foldPdfPageText("quar\u00ad\n terly"), "quarterly")).toBe(false);
    expect(pdfFindIncludes(foldPdfPageText("foo\u00ad\n\u00ad\nbar"), "foobar")).toBe(true);
    expect(pdfFindMatchRuns(["foo\u00ad", "\n", "\u00ad", "\n", "bar"], "foobar")).toEqual([
      true,
      false,
      false,
      false,
      true,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("quarterly"), "quar\u00adterly")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("quarterly"), "quar\u00ad\nterly")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("quarterly"), "\u00ad")).toBe(false);
    expect(pdfFindMatchRuns(["quarterly"], "\u00ad")).toEqual([false]);
    expect(pdfFindMatchRuns(["Cafe", "\u0301\u00ad", "\n", "s"], "cafés")).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("foo-\u00ad\nbar"), "foo-bar")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("foo-\n\u00adbar"), "foobar")).toBe(true);
    expect(pdfFindMatchRuns(["foo-", "\n", "\u00adbar"], "foobar")).toEqual([true, false, true]);
    expect(pdfFindIncludes(foldPdfPageText("Wi\u00ad-\nFi"), "wi-fi")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("Wi\u00ad-\nFi"), "Wi\u00ad-Fi")).toBe(true);
    expect(pdfFindMatchRuns(["Wi\u00ad-", "\n", "Fi"], "wi-fi")).toEqual([true, false, true]);
    expect(pdfFindIncludes(foldPdfPageText("Wi-\n\u00adFi"), "wi-fi")).toBe(true);
    expect(pdfFindMatchRuns(["Wi-", "\n", "\u00adFi"], "wi-fi")).toEqual([true, false, true]);
    expect(pdfFindIncludes(foldPdfPageText("a\u0308\u0301\u00ad-\nB"), "a\u0308\u0301-b")).toBe(
      true,
    );
    expect(pdfFindIncludes(foldPdfPageText("caf\u00e9"), "cafe\u00ad\u0301")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("cafe\u00ad\u0301"), "caf\u00e9")).toBe(true);
    expect(pdfFindMatchRuns(["Cafe", "\u00ad", "\u0301"], "caf\u00e9")).toEqual([
      true,
      false,
      true,
    ]);
    expect(pdfFindMatchRuns(["Cafe", "\u00ad", "\n", "\u0301"], "caf\u00e9")).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(pdfFindMatchRuns(["caf\u00e9"], "cafe\u00ad\u0301")).toEqual([true]);
  });

  it("joins hyphenated words when the letter before the hyphen carries combining marks", () => {
    expect(pdfFindIncludes(foldPdfPageText("क\u093e-\nख"), "क\u093eख")).toBe(true);
    expect(pdfFindMatchRuns(["क", "\u093e-", "\n", "ख"], "क\u093eख")).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("a\u0308\u0301-\nb"), "a\u0308\u0301b")).toBe(true);
    expect(pdfFindMatchRuns(["a\u0308", "\u0301-", "\n", "b"], "a\u0308\u0301b")).toEqual([
      true,
      true,
      false,
      true,
    ]);
    // Soft hyphens with trailing combining marks also join cleanly across line breaks.
    expect(pdfFindIncludes(foldPdfPageText("क\u093e\u00ad\nख"), "क\u093eख")).toBe(true);
    expect(pdfFindMatchRuns(["क", "\u093e\u00ad", "\n", "ख"], "क\u093eख")).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("क\u093e-\n\u00adख"), "क\u093eख")).toBe(true);
    expect(pdfFindMatchRuns(["क", "\u093e-", "\n", "\u00adख"], "क\u093eख")).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(pdfFindIncludes(foldPdfPageText("a\u0308\u0301\u00ad-\nb"), "a\u0308\u0301b")).toBe(
      true,
    );
    expect(pdfFindMatchRuns(["a\u0308", "\u0301\u00ad-", "\n", "b"], "a\u0308\u0301b")).toEqual([
      true,
      true,
      false,
      true,
    ]);
    // Compound wraps and non-letters with trailing combining marks still keep their hyphen.
    expect(pdfFindIncludes(foldPdfPageText("a\u0308\u0301-\nB"), "a\u0308\u0301-b")).toBe(true);
    expect(pdfFindIncludes(foldPdfPageText("1\u0301-\nb"), "1\u0301-b")).toBe(true);
    expect(pdfFindMatchRuns(["1\u0301-", "\n", "b"], "1\u0301b")).toEqual([false, false, false]);
  });
});
