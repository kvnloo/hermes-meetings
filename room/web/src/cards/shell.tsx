import { memo, type ReactNode } from "react";
import type { Card } from "../model/types";

export function AuthorBadge({ card }: { card: Card }) {
  const a = card.author;
  return (
    <span className={`badge ${a.kind}`} title={`${a.kind} ${a.peerId}`}>
      {a.kind === "agent" ? "◆ " : ""}{a.name}
    </span>
  );
}

export const CardShell = memo(function CardShell(props: {
  card: Card; selected?: boolean; className?: string; header?: ReactNode; children: ReactNode; style?: React.CSSProperties;
}) {
  const { card, selected } = props;
  const cls = ["card", `card-${card.type}`, `state-${card.state}`, card.author.kind === "agent" ? "by-agent" : "", selected ? "selected" : "", props.className ?? ""].join(" ");
  return (
    <div className={cls} data-card-id={card.id} data-card-type={card.type} data-state={card.state} style={props.style}>
      {props.header}
      {props.children}
    </div>
  );
});
