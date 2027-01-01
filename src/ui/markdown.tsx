// Native document rendering for untrusted workspace files. Neither the parser
// nor a link/image handler may open URLs, fetch content or resolve local paths.
import { Scroll, View } from "nsh";
import { TextView, type MarkdownOptions, type TextViewClasses, type TextViewRef } from "nsh/base";

const options: MarkdownOptions = {
  alerts: true, html: false, images: false, links: false, mdx: false,
};
const classes: TextViewClasses = {
  root: "text-foreground text-[14px]",
  paragraph: "leading-[22px]",
  heading: "font-semibold text-foreground",
  heading1: "text-[24px] pb-2 border-b border-pane-border",
  heading2: "text-[19px] mt-2",
  heading3: "text-[16px]",
  blockquote: "pl-3 border-l-2 border-link text-fg-secondary",
  code: "font-mono text-[13px] bg-field",
  codeBlock: "bg-field rounded-(--radius-field) border border-pane-border",
  codeBlockHeader: "text-fg-secondary text-[11px]",
  codeBlockCode: "font-mono text-[13px] text-foreground",
  tableHead: "bg-field",
  tableCell: "border-pane-border text-[13px]",
  tableHeaderCell: "border-pane-border text-[13px] font-semibold",
  listMarker: "text-fg-secondary",
  rule: "bg-pane-border",
};

// Hosted issues often use <details> and <summary>. TextView turns simple
// markup into native blocks, without a browser or script execution. Image
// and link handling stay disabled, including for embedded HTML.
const prose: MarkdownOptions = { ...options, html: true };

/** An inline, selectable block for documents that already own their scroll view. */
export function MarkdownBlock(props: { text: string; testID?: string }) {
  return (
    <TextView testID={props.testID} markdown={props.text} options={prose} classes={classes}
      selectable links="report" contextMenu={[{ id: "copy" }]} codeBlockActions={[{ id: "copy" }]}
      codeBlockLanguageLabel codeBlockScrollbar tableScrollbar />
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
