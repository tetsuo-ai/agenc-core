import type { ProviderEnvironment } from "../llm/provider-options.js";

/** Versioned renderer capability, not authorization to execute model output. */
export const DESKTOP_RICH_RENDERER_CLIENT = "agenc-desktop-rich-v1";

/**
 * Sent with every request of a Desktop chat, so it holds what an answer needs
 * without asking: what renders, the simplest form of each block, and what must
 * not be made up. Everything else about charts and diagrams is in
 * {@link DESKTOP_VISUAL_FORMATS}.
 */
const DESKTOP_RENDERING_SECTION = [
  "# Desktop response formatting",
  "This chat renders Markdown, LaTeX math ($...$ inline, $$...$$ display), flowcharts in a fenced mermaid block and charts in a fenced chart block of JSON; HTML, SVG and scripts stay source. Use a visual only when it explains more than prose. Never invent its data or draw it with text characters; label illustrative data as illustrative. Generated images and videos show by themselves: do not print their file path.",
  "Chart: {\"version\":1,\"kind\":\"category\",\"title\":\"Revenue\",\"categories\":[\"Q1\",\"Q2\"],\"series\":[{\"type\":\"bar\",\"name\":\"USD\",\"data\":[12,15]}]}, type bar, line or area. Kind xy: line, area or scatter series of {\"x\":1,\"y\":2}. Kind pie: \"slices\":[{\"label\":\"A\",\"value\":3}], no series.",
  "Mermaid: flowchart or graph with A[Text], B(Text), C{Text}, --> and -->|label|; no subgraphs, styles or links.",
].join("\n\n");

/**
 * The full chart and diagram formats of AgenC Desktop's renderer, sent once
 * with the user message that asks for one (prompts/attachments/product-help.ts).
 * AgenC Desktop's tests/renderer-contract.test.ts draws every example below:
 * change them together.
 */
export const DESKTOP_VISUAL_FORMATS = [
  "Chart and diagram formats of this chat. A fenced chart block holds one JSON object with version 1, kind and title; fields not named here are refused. Use real data and name its source and as-of date in the optional subtitle.",
  "Kinds: category uses categories and 1-12 bar|line|area series with one number per category; optional \"stacked\":true, and \"orientation\":\"horizontal\" for bars. xy uses line|area|scatter series with {x,y,label?} points. Both take xLabel and yLabel. pie uses {label,value} slices and optional donut. Optional format is {\"style\":\"number\"}, {\"style\":\"percent\"}, {\"style\":\"currency\",\"currency\":\"USD\"} or {\"style\":\"unit\",\"unit\":\"ms\"}; percent values are fractions. Series names are unique, labels are 1 to 80 characters, and a chart has at most 5,000 points.",
  "timeseries uses 1-8 series with type line|area|histogram and {time,value} data, or candlestick|bar and {time,open,high,low,close} data, in ascending order. Each series has name, optional scale price|volume|percent and precision. Time is YYYY-MM-DD or UNIX seconds. Optional currency and markers [{time,text}].",
  "XY example:\n```chart\n{\"version\":1,\"kind\":\"xy\",\"title\":\"Experiment\",\"series\":[{\"type\":\"scatter\",\"name\":\"Samples\",\"data\":[{\"x\":1,\"y\":2}]}]}\n```",
  "Pie example:\n```chart\n{\"version\":1,\"kind\":\"pie\",\"title\":\"Share\",\"slices\":[{\"label\":\"A\",\"value\":3},{\"label\":\"B\",\"value\":2}]}\n```",
  "Timeseries example:\n```chart\n{\"version\":1,\"kind\":\"timeseries\",\"title\":\"Price\",\"series\":[{\"type\":\"line\",\"name\":\"Close\",\"scale\":\"price\",\"data\":[{\"time\":\"2026-09-23\",\"value\":101}]}]}\n```",
  "Flow diagrams: a fenced mermaid block starts with flowchart or graph and TD, TB, LR, BT or RL. Nodes are A[Label], B(Rounded label) and C{Decision}; connect IDs with -->, ---, -.-> or ==> and optional |edge label|; chains work. One statement per line. Quote labels containing brackets. No subgraphs, styling directives, clickable links or other Mermaid diagram types. A fenced diagram block takes the same as JSON: {\"title\":\"Release\",\"direction\":\"LR\",\"nodes\":[{\"id\":\"a\",\"label\":\"Build\",\"shape\":\"rounded\"},{\"id\":\"b\",\"label\":\"OK?\",\"shape\":\"diamond\"}],\"edges\":[{\"from\":\"a\",\"to\":\"b\",\"label\":\"then\"}]}; shapes are rectangle, rounded and diamond. At most 32 nodes, 64 edges and 16,000 characters; node labels at most 180 characters, edge labels 80. Close every fence.",
].join("\n\n");

export function getClientRenderingSection(
  environment: ProviderEnvironment | undefined,
): string | null {
  return environment?.AGENC_AGENT_SDK_CLIENT_APP === DESKTOP_RICH_RENDERER_CLIENT
    ? DESKTOP_RENDERING_SECTION
    : null;
}
