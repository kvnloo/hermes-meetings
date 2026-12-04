import type { NodeTypes } from "@xyflow/react";
import { ArtifactNode } from "./artifact";
import { CodeNode, DecisionNode, FoldedNode, FrameNode, ImageNode, LinkNode, PollNode, ReceiptNode, StickyNode, StrokeNode } from "./basic";
import { EchoNode } from "./echo";
import { PatchNode } from "./patch";
import { VariantSetNode } from "./variants";
import { VideoNode } from "./video";

/** One custom React Flow node per card type, plus "folded" and "patch" renderings. */
export const nodeTypes: NodeTypes = {
  sticky: StickyNode, text: StickyNode, frame: FrameNode, stroke: StrokeNode, image: ImageNode,
  video: VideoNode, link: LinkNode, code: CodeNode, artifact: ArtifactNode, variant_set: VariantSetNode,
  receipt: ReceiptNode, poll: PollNode, decision: DecisionNode, echo: EchoNode,
  folded: FoldedNode, patch: PatchNode,
} as NodeTypes;
