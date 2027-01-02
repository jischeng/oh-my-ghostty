// Native document rendering for untrusted workspace files. Uses NSH's native
// TextView directly without custom Markdown parsers. Neither the parser nor a
// link/image handler may auto-open URLs, fetch remote content or resolve paths.
import { Scroll, View } from "nsh";
import { TextView, type MarkdownOptions, type TextViewClasses, type TextViewRef } from "nsh/base";

const options: MarkdownOptions = {
  alerts: true, html: false, images: false, links: false, mdx: false,
};
const classes: TextViewClasses = {
  root: "text-foreground text-[14px] leading-[22px]",
  paragraph: "leading-[22px]",
  heading: "font-semibold text-foreground",
  heading1: "text-[22px] pb-2 border-b border-separator",
  heading2: "text-[18px] pb-1.5 mt-2 border-b border-separator/70",
  heading3: "text-[15.5px] mt-1.5",
  heading4: "text-[14px] mt-1",
  blockquote: "pl-3.5 border-l-[3px] border-separator text-fg-secondary",
  code: "font-mono text-[12.5px] bg-field px-1 py-0.5 rounded-[4px]",
  codeBlock: "bg-field rounded-(--radius-field) border border-pane-border",
  codeBlockHeader: "text-fg-secondary text-[11px]",
  codeBlockCode: "font-mono text-[12.5px] text-foreground",
  keyboard: "font-mono text-[12px] bg-field border border-pane-border rounded-[4px] px-1",
  details: "rounded-(--radius-field) border border-pane-border/80 bg-field/40 px-3 py-2",
  summary: "font-medium text-foreground",
  tableHead: "bg-field",
  tableCell: "border-pane-border text-[13px]",
  tableHeaderCell: "border-pane-border text-[13px] font-semibold",
  listMarker: "text-fg-secondary",
  link: "text-link",
  rule: "bg-separator",
};

// Hosted issues often use <details> and <summary>. TextView turns simple
// markup into native blocks, without a browser or script execution. Image
// fetching stays disabled; link clicks only report when a caller handles them.
const prose: MarkdownOptions = { ...options, html: true };
const proseWithLinks: MarkdownOptions = { ...prose, links: true };

/** An inline, selectable block for documents that already own their scroll view. */
export function MarkdownBlock(props: {
  text: string;
  testID?: string;
  onLinkPress?: (url: string) => void;
}) {
  return (
    <TextView testID={props.testID} markdown={props.text}
      options={props.onLinkPress ? proseWithLinks : prose} classes={classes}
      selectable links="report" contextMenu={[{ id: "copy" }]} codeBlockActions={[{ id: "copy" }]}
      codeBlockLanguageLabel codeBlockScrollbar tableScrollbar
      onLinkPress={props.onLinkPress ? event => { if (event.url) props.onLinkPress!(event.url); } : undefined} />
  );
}

export function MarkdownDocument(props: {
  text: string;
  id: string;
  onRef: (view: TextViewRef) => void;
  onSelect: (selected: boolean) => void;
}) {
  return (
    <Scroll class="flex-1 min-h-0 bg-pane" contentClass="items-center" testID={props.id}>
      <View class="w-full px-5 py-4" style={{ maxWidth: 810 }}>
        <TextView ref={props.onRef} markdown={props.text} options={options} classes={classes}
          selectable links="report" codeBlockLanguageLabel codeBlockScrollbar tableScrollbar
          onSelectionChange={event => props.onSelect(!!event.text)} />
      </View>
    </Scroll>
  );
}
