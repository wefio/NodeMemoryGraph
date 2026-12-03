import type { ComposedFrame, SelectedSurfaceRow, SurfaceRow } from "../surface-frame.ts";

type PublicRow<R extends SurfaceRow> = R extends SurfaceRow
  ? Pick<R, "kind" | "purpose" | "source"> & Pick<SelectedSurfaceRow, "density"> & R["payload"]
  : never;

export type PublicSurfaceRowJson = PublicRow<SurfaceRow>;

export function emitJson(frame: ComposedFrame): readonly PublicSurfaceRowJson[] {
  return frame.rows.map(({ row, density }) => {
    const { kind, purpose, source, payload } = row;
    if (kind === "text_block") return { kind, purpose, source, density, text: payload.text };
    return { kind, purpose, source, density, ...payload } as PublicSurfaceRowJson;
  });
}
