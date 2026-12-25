import type { ReactNode } from "react";

import { type Meter, SEGMENT_LABEL, SEGMENT_SHORT_LABEL } from "./machineResources.logic";
import type { DiskState } from "./machineResources.work";

/**
 * A stacked bar of Persi tasks, the Persi app and everything else, with the free
 * part as the track. Other apps are hatched, so the split never rests on colour. Under
 * it each part says its share of the whole machine; the four always add up to 100 (2036).
 */
export function ResourceMeter(props: { readonly meter: Meter }): ReactNode {
  const { meter } = props;
  return (
    <div className="mr-meter">
      <div className="mr-meter-cap">
        <span>
          <strong>{meter.title}</strong> <span className="mr-num">{meter.caption}</span>
          {meter.metric === null ? null : <span className="mr-muted"> · {meter.metric}</span>}
        </span>
        <span className="mr-num mr-muted">{meter.percent}%</span>
      </div>
      <div className="mr-bar" role="img" aria-label={meter.description}>
        {meter.segments.map((segment) =>
          segment.share > 0.001 ? (
            <span
              key={segment.key}
              className="mr-seg"
              data-kind={segment.key}
              style={{ flexGrow: segment.share, flexBasis: 0 }}
            />
          ) : null,
        )}
      </div>
      <ul className="mr-legend" aria-label={`${meter.title}, share of this machine`}>
        {meter.segments.map((segment) => (
          <li key={segment.key} title={SEGMENT_LABEL[segment.key]}>
            <span className="mr-swatch mr-seg" data-kind={segment.key} aria-hidden />
            {SEGMENT_SHORT_LABEL[segment.key]}
            <span className="mr-num mr-legend-share">{segment.percentText}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * A row's figure: its share of the whole machine first, the cores or GB under it. Without a
 * share (a machine whose size is unknown) only the cores or GB show.
 */
export function ShareFigure(props: {
  readonly share: string;
  readonly value: string;
}): ReactNode {
  return (
    <span className="mr-fig mr-num">
      {props.share === "" ? null : <span className="mr-fig-share">{props.share}</span>}
      <span className="mr-fig-value">{props.value}</span>
    </span>
  );
}

/** A table cell's share of the machine, on its own line under the cores or GB. */
export function ShareLine(props: { readonly share: string }): ReactNode {
  return props.share === "" ? null : <span className="mr-lb-pct">{props.share}</span>;
}

/**
 * Free space on the disk that holds Persi's data, as one bar of used against free (1922).
 * Low space is said in words beside the figure and tints the bar, never colour alone.
 */
export function DiskMeter(props: { readonly disk: DiskState }): ReactNode {
  const { disk } = props;
  return (
    <div className="mr-meter" data-disk={disk.level}>
      <div className="mr-meter-cap">
        <span>
          <strong>Disk space</strong> <span className="mr-num">{disk.caption}</span>
          {disk.warning === null ? null : (
            <span className="mr-warn" role="status" aria-label={`Disk space: ${disk.warning}`}>
              {" "}
              · {disk.warning}
            </span>
          )}
        </span>
        <span className="mr-num mr-muted">{disk.percentUsed}% used</span>
      </div>
      <div className="mr-bar" role="img" aria-label={disk.description}>
        <span
          className="mr-seg"
          data-kind="disk"
          style={{ flexGrow: Math.max(0.002, disk.usedShare), flexBasis: 0 }}
        />
        <span
          className="mr-seg"
          data-kind="free"
          style={{ flexGrow: Math.max(0.002, 1 - disk.usedShare), flexBasis: 0 }}
        />
      </div>
    </div>
  );
}

/** The 46px meter inside the pill: used parts only, the rest is track. */
export function MiniMeter(props: { readonly meter: Meter }): ReactNode {
  return (
    <span className="mr-mini" aria-hidden>
      {props.meter.segments
        .filter((segment) => segment.key !== "free")
        .map((segment) => (
          <span
            key={segment.key}
            className="mr-seg"
            data-kind={segment.key}
            style={{ width: `${(segment.share * 100).toFixed(2)}%` }}
          />
        ))}
    </span>
  );
}
