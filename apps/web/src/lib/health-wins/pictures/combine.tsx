import type { ReactElement } from "react";
import type { CombineCardTest, CombineCharts } from "../engine/combine";

/** Pictures are drawn on a 402-point square and rendered at 1080 pixels. */
const SIDE = 1080;
const k = SIDE / 402;
const px = (points: number) => Math.round(points * k * 10) / 10;

const serif = "Fraunces";
const sans = "DM Sans";
const cream = "#F4EFE7";
const ink = "#232C17";
const olive = "#5A6E32";

/** Each test's short name on a picture. Unknown keys keep the server's title. */
const shortNames: Record<string, string> = {
  grip_strength: "Grip", broad_jump: "Broad jump", single_leg_10s: "One-leg hold", tandem_10s: "Heel to toe",
  sppb_balance: "Balance", seated_reach: "Reach", sitting_rising: "Sit to stand", pushups_max: "Push-ups",
  pushups_knees: "Knee push-ups", pushups_wall: "Wall push-ups", pullups_max: "Pull-ups", chair_stand_30s: "Chair stands",
  squats_max: "Squats", step_3min: "Step test", march_2min: "March",
};
const shortName = (test: CombineCardTest) => shortNames[test.key] ?? test.title;

/** The word after a number: the station's unit, seconds as "sec". */
function unitWord(unit: string) {
  return unit === "s" ? "sec" : unit;
}

function numberText(value: number) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/u, "");
}

/** A standout test's rank and dot: gold for the top 1%, silver 5%, bronze 10%. Below that, no words. */
function metal(percentile: number | undefined) {
  if (percentile === undefined || percentile < 90) return null;
  if (percentile >= 99) return { text: "#E8CF8E", dot: "linear-gradient(135deg, #EBD18B 0%, #D9B969 55%, #C59D4E 100%)" };
  if (percentile >= 95) return { text: "#DAD6CE", dot: "linear-gradient(135deg, #F4F2EE 0%, #BDB8AE 100%)" };
  return { text: "#DDAA80", dot: "linear-gradient(135deg, #EDCDAE 0%, #B98257 100%)" };
}

function Wordmark({ color }: { color: string }) {
  return <div style={{ display: "flex", fontFamily: serif, fontSize: px(22), fontWeight: 600, letterSpacing: px(-0.4), color }}>murph</div>;
}

type Picture = { element: ReactElement; width: number; height: number };
type Chart<T extends CombineCharts["combine"]["type"]> = Extract<CombineCharts["combine"], { type: T }>;

/** The test's place in its group: the middle is average, the dot is the member. Shared ranks start at average. */
function Track({ percentile, ground, dot }: { percentile: number; ground: string; dot: string }) {
  const width = px(139);
  const size = px(14);
  return (
    <div style={{ display: "flex", position: "relative", width, height: size }}>
      <div style={{ position: "absolute", left: 0, top: px(4), width, height: px(6), borderRadius: px(3), backgroundColor: "#FFFFFF1A" }} />
      <div style={{ position: "absolute", left: width / 2, top: px(4), width: width / 2, height: px(6), borderRadius: px(3), backgroundColor: "#FFFFFF2E" }} />
      <div style={{
        position: "absolute", left: (Math.min(100, percentile) / 100) * (width - size), top: 0, width: size, height: size,
        borderRadius: size, border: `${px(2.5)}px solid ${ground}`, backgroundImage: dot,
      }} />
    </div>
  );
}

/**
 * Strength or Movement: up to four tests as tiles in the order they were taken, each with its number and,
 * when it ranks at average or better, a track with the member's dot. The top 10% say their rank.
 */
export function combineTestsPicture(chart: Chart<"combine_tests">): Picture {
  const shown = chart.tests.slice(0, 4);
  const more = chart.tests.length - shown.length;
  const rows = [shown.slice(0, 2), shown.slice(2, 4)].filter(row => row.length);
  const ground = chart.part === "strength" ? "#232924" : olive;
  const plain = chart.part === "strength" ? "linear-gradient(#C9D3AE, #C9D3AE)" : `linear-gradient(${cream}, ${cream})`;
  const tracked = shown.some(test => test.percentile !== undefined);
  const foot = [
    tracked && chart.against ? `Middle of each line is average for ${chart.against}` : "Murph Combine",
    more > 0 ? `${more} more ${more === 1 ? "test" : "tests"}` : null,
  ].filter(Boolean).join(" · ");
  const element = (
    <div style={{
      width: SIDE, height: SIDE, display: "flex", flexDirection: "column", justifyContent: "space-between",
      padding: `${px(22)}px ${px(24)}px`, backgroundColor: ground,
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", fontFamily: serif, fontSize: px(30), fontWeight: 600, letterSpacing: px(-0.6), color: cream }}>
          {chart.part === "strength" ? "Strength" : "Movement"}
        </div>
        <Wordmark color="#FFFFFF80" />
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: px(12) }}>
        {rows.map((row, index) => (
          <div key={index} style={{ display: "flex", gap: px(12) }}>
            {row.map(test => {
              const look = metal(test.percentile);
              return (
                <div key={test.key} style={{
                  flex: 1, height: px(132), display: "flex", flexDirection: "column", justifyContent: "space-between",
                  padding: `${px(14)}px ${px(16)}px ${px(16)}px`, borderRadius: px(20), backgroundColor: "#FFFFFF12",
                }}>
                  <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", height: px(20) }}>
                    {look && test.label ? (
                      <div style={{ display: "flex", fontFamily: sans, fontSize: px(13), fontWeight: 600, color: look.text }}>{test.label}</div>
                    ) : null}
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: px(10) }}>
                    <div style={{ display: "flex", flexDirection: "column" }}>
                      <div style={{ display: "flex", alignItems: "baseline", gap: px(4) }}>
                        <div style={{ display: "flex", fontFamily: serif, fontSize: px(44), fontWeight: 600, letterSpacing: px(-1.3), lineHeight: 1, color: cream }}>
                          {numberText(test.value)}
                        </div>
                        <div style={{ display: "flex", fontFamily: sans, fontSize: px(14), fontWeight: 600, color: "#FFFFFFB3" }}>
                          {unitWord(test.unit)}
                        </div>
                      </div>
                      <div style={{ display: "flex", marginTop: px(2), fontFamily: sans, fontSize: px(15), fontWeight: 600, color: cream }}>
                        {shortName(test)}
                      </div>
                    </div>
                    {test.percentile === undefined ? <div style={{ display: "flex", height: px(14) }} />
                      : <Track percentile={test.percentile} ground={ground} dot={look?.dot ?? plain} />}
                  </div>
                </div>
              );
            })}
            {row.length === 1 ? <div style={{ display: "flex", flex: 1 }} /> : null}
          </div>
        ))}
      </div>
      <div style={{ display: "flex", minHeight: px(18), fontFamily: sans, fontSize: px(13), fontWeight: 600, color: "#FFFFFFB3" }}>{foot}</div>
    </div>
  );
  return { element, width: SIDE, height: SIDE };
}

/** A point on the shape: angle from straight up, clockwise. */
function at(center: { x: number; y: number }, radius: number, index: number, count: number) {
  const angle = -Math.PI / 2 + (2 * Math.PI * index) / count;
  return { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) };
}

/** Up to four tests as lines, for a cover with too few ranks to draw a shape. */
function TestLines({ tests }: { tests: readonly CombineCardTest[] }) {
  return (
    <div style={{ position: "absolute", left: px(32), right: px(32), top: px(64), display: "flex", flexDirection: "column", gap: px(10) }}>
      {tests.slice(0, 4).map(test => (
        <div key={test.key} style={{ display: "flex", alignItems: "baseline", gap: px(8) }}>
          <div style={{ display: "flex", fontFamily: serif, fontSize: px(34), fontWeight: 600, letterSpacing: px(-1), lineHeight: 1, color: ink }}>
            {numberText(test.value)}
          </div>
          <div style={{ display: "flex", fontFamily: sans, fontSize: px(15), fontWeight: 600, color: "#6B6F66" }}>
            {`${unitWord(test.unit)} · ${shortName(test)}`}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The cover: the ranked tests as one shape (each spoke a test, the rim the top of its group) and the overall
 * rank under it. Shared ranks start at average, so the shape never shrinks below its middle ring. Fewer than
 * three ranked tests list the tests instead. No overall rank (below Top 40%, or no sex on file) says how many
 * tests were done.
 */
export function combineShapePicture(chart: Chart<"combine_shape">): Picture {
  const ranked = chart.tests.flatMap(test => test.percentile === undefined ? [] : [{ ...test, percentile: test.percentile }]);
  const center = { x: px(201), y: px(150) };
  const radius = px(76);
  const spokes = ranked.length >= 3 ? ranked : [];
  const points = (list: readonly { x: number; y: number }[]) => list.map(point => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ");
  const ring = (fraction: number) => points(spokes.map((_, index) => at(center, radius * fraction, index, spokes.length)));
  const shape = spokes.map((test, index) => at(center, radius * Math.max(0.08, test.percentile / 100), index, spokes.length));
  const headline = chart.rank?.label ?? "Murph Combine";
  const line = chart.rank
    ? ["Murph Combine", chart.against ? `vs ${chart.against}` : null].filter(Boolean).join(" · ")
    : `${chart.tests.length} ${chart.tests.length === 1 ? "test" : "tests"} done`;
  const element = (
    <div style={{ width: SIDE, height: SIDE, display: "flex", position: "relative", backgroundColor: cream }}>
      <div style={{ position: "absolute", right: px(24), top: px(22), display: "flex" }}><Wordmark color={ink} /></div>
      {spokes.length ? (
        <svg width={SIDE} height={SIDE} viewBox={`0 0 ${SIDE} ${SIDE}`} style={{ position: "absolute", left: 0, top: 0 }}>
          {[0.25, 0.5, 0.75, 1].map(fraction => (
            <polygon key={fraction} points={ring(fraction)} fill="none" stroke="#D8D1C3" strokeWidth={px(1)} />
          ))}
          {spokes.map((_, index) => {
            const end = at(center, radius, index, spokes.length);
            return <line key={index} x1={center.x} y1={center.y} x2={end.x} y2={end.y} stroke="#D8D1C3" strokeWidth={px(1)} />;
          })}
          <polygon points={points(shape)} fill={olive} fillOpacity={0.85} stroke={olive} strokeWidth={px(2)} strokeLinejoin="round" />
          {shape.map((point, index) => <circle key={index} cx={point.x} cy={point.y} r={px(3)} fill={olive} />)}
        </svg>
      ) : <TestLines tests={chart.tests} />}
      {spokes.map((test, index) => {
        const point = at(center, radius + px(12), index, spokes.length);
        const side = point.x - center.x;
        const width = px(110);
        // Labels beside the shape grow away from it; those above and below are centered on their spoke.
        const left = side > px(8) ? point.x : side < -px(8) ? point.x - width : point.x - width / 2;
        const align = side > px(8) ? "flex-start" : side < -px(8) ? "flex-end" : "center";
        const top = point.y - px(8) + (point.y < center.y - radius * 0.9 ? -px(6) : point.y > center.y + radius * 0.9 ? px(6) : 0);
        return (
          <div key={test.key} style={{
            position: "absolute", left, top, width, display: "flex", justifyContent: align,
            fontFamily: sans, fontSize: px(12), fontWeight: 600, color: "#4A4F45",
          }}>{shortName(test)}</div>
        );
      })}
      <div style={{
        position: "absolute", left: 0, right: 0, bottom: px(28), display: "flex", flexDirection: "column", alignItems: "center",
      }}>
        <div style={{ display: "flex", fontFamily: serif, fontSize: px(chart.rank ? 64 : 48), fontWeight: 600, letterSpacing: px(-2.4), lineHeight: 1, color: ink }}>
          {headline}
        </div>
        <div style={{ display: "flex", marginTop: px(8), fontFamily: sans, fontSize: px(15), fontWeight: 600, color: "#6B6F66" }}>{line}</div>
      </div>
    </div>
  );
  return { element, width: SIDE, height: SIDE };
}
