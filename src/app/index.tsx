import { useEffect, useMemo, useState } from "react";
import {
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

// ======================================================
// FIREBASE LIVE POLLING CONFIG & TYPES
// ======================================================

const FIREBASE_LIVE_URL =
  "https://fruitwaste-default-rtdb.firebaseio.com/fruitwaste/live.json";
const POLL_INTERVAL_MS = 2500;
const LIVE_RULE_VERSION = "esp32-v1";
const APPROVED_LETTER_RULE_VERSION: string | null = LIVE_RULE_VERSION;

type Esp32LivePayload = {
  temp?: number;
  moisture?: number;
  ph?: number;
  phClass?: "Acidic" | "Neutral" | "Alkaline" | string;
  n?: number;
  p?: number;
  k?: number;
  grade?: "A" | "B" | "C" | "E" | string;
  status?: string;
  heater?: boolean;
  motor?: boolean;
  uptimeSec?: number;
  batchId?: string;
};

// ======================================================
// COLORS
// ======================================================

const colors = {
  lime: "#E5F6AC",
  pale: "#F5F9EC",
  green: "#244C38",
  ink: "#182C23",
  muted: "#65736B",
  line: "#E4EBDD",
  white: "#FFFFFF",
  teal: "#0D9488",
  tealSoft: "#CCFBF1",
  gradeA: "#1E7E48",
  gradeABg: "#E8F6EE",
  gradeB: "#C87A14",
  gradeBBg: "#FFF4E2",
  gradeC: "#C63A2B",
  gradeCBg: "#FDECE9",
};

// ======================================================
// MONITORING DATA TYPES
// ======================================================

type Grade = "C" | "B" | "A";

type HistoryFilter =
  | "all"
  | "A"
  | "B"
  | "C"
  | "today"
  | "week"
  | "month";

type Channel =
  | "temperature"
  | "moisture"
  | "ph"
  | "nitrogen"
  | "phosphorus"
  | "potassium";

type Reading = {
  value: number | null;
  unit: string;
  measuredAt: string;
  maxAgeSeconds: number;
  valid: boolean;
  validated: boolean;
};

type TelemetrySnapshot = {
  temperature: number | null;
  ph: number | null;
  moisture: number | null;
  nitrogen: number | null;
  phosphorus: number | null;
  potassium: number | null;
};

type Assessment = {
  id: string;
  batchId: string;
  sampleId: string;
  assessedAt: string;
  validUntil: string;
  stage: "assessment" | "processing";
  inputChecksPassed: boolean;
  qualityRuleVersion: string;
  result: "meets" | "does-not-meet" | "unavailable";
  reason: string;
  letterGrade: Grade | null;
  letterRuleVersion: string | null;
  telemetry?: TelemetrySnapshot;
};

type MonitoringData = {
  batchId: string | null;
  connection: "connected" | "offline" | "not-configured";
  lastSyncAt: string | null;
  readings: Partial<Record<Channel, Reading>>;
  machine: {
    measuredAt: string;
    validUntil: string;
    heaterCommand: string;
    mixerCommand: string;
    heaterFeedback: string | null;
    mixerFeedback: string | null;
  } | null;
  assessments: Assessment[];
};

const EMPTY_DATA: MonitoringData = {
  batchId: null,
  connection: "not-configured",
  lastSyncAt: null,
  readings: {},
  machine: null,
  assessments: [],
};

const CHANNELS: [Channel, string][] = [
  ["temperature", "Temperature"],
  ["moisture", "Moisture"],
  ["ph", "pH"],
  ["nitrogen", "Nitrogen (N)"],
  ["phosphorus", "Phosphorus (P)"],
  ["potassium", "Potassium (K)"],
];

const RESULTS = {
  meets: "Meets selected quality criteria",
  "does-not-meet": "Does not meet selected quality criteria",
  unavailable: "Assessment unavailable",
};

const FILTER_OPTIONS: { key: HistoryFilter; label: string }[] = [
  { key: "all", label: "All Assessments" },
  { key: "A", label: "Grade A" },
  { key: "B", label: "Grade B" },
  { key: "C", label: "Grade C" },
  { key: "today", label: "Today" },
  { key: "week", label: "This Week" },
  { key: "month", label: "This Month" },
];

// ======================================================
// LIVE PAYLOAD MAPPER
// ======================================================

function toFiniteNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function mapLivePayloadToMonitoringData(
  raw: unknown,
  prev: MonitoringData,
  syncedAtIso: string
): MonitoringData {
  if (!raw || typeof raw !== "object") {
    return {
      ...prev,
      connection: prev.lastSyncAt ? "offline" : "not-configured",
    };
  }

  const payload = raw as Esp32LivePayload;
  const batchId =
    typeof payload.batchId === "string" && payload.batchId.trim()
      ? payload.batchId.trim()
      : prev.batchId ?? "ESP32-LIVE";

  const statusText =
    typeof payload.status === "string" && payload.status.trim()
      ? payload.status.trim()
      : "OK";
  const isSensorOk = statusText.toUpperCase() === "OK";

  const validUntilIso = new Date(
    Date.parse(syncedAtIso) + 10_000
  ).toISOString();

  const makeReading = (
    val: unknown,
    unit: string,
    extraValid = true
  ): Reading => {
    const num = toFiniteNumber(val);
    return {
      value: num,
      unit,
      measuredAt: syncedAtIso,
      maxAgeSeconds: 10,
      valid: num !== null && isSensorOk && extraValid,
      validated: true,
    };
  };

  const rawPh = toFiniteNumber(payload.ph);
  const phRounded =
    rawPh !== null ? Math.round(rawPh * 100) / 100 : null;

  const readings: Partial<Record<Channel, Reading>> = {
    temperature: makeReading(payload.temp, "°C"),
    moisture: makeReading(payload.moisture, "%"),
    ph: makeReading(phRounded, "pH"),
    nitrogen: makeReading(payload.n, "mg/kg"),
    phosphorus: makeReading(payload.p, "mg/kg"),
    potassium: makeReading(payload.k, "mg/kg"),
  };

  const hasHeater = typeof payload.heater === "boolean";
  const hasMotor = typeof payload.motor === "boolean";
  const heaterState = hasHeater
    ? payload.heater
      ? "ON"
      : "OFF"
    : "Unknown";
  const motorState = hasMotor
    ? payload.motor
      ? "ON"
      : "OFF"
    : "Unknown";

  const machine: MonitoringData["machine"] =
    hasHeater || hasMotor
      ? {
          measuredAt: syncedAtIso,
          validUntil: validUntilIso,
          heaterCommand: heaterState,
          mixerCommand: motorState,
          heaterFeedback: hasHeater ? heaterState : null,
          mixerFeedback: hasMotor ? motorState : null,
        }
      : prev.machine;

  const rawGrade =
    typeof payload.grade === "string"
      ? payload.grade.trim().toUpperCase()
      : "";
  const letterGrade: Grade | null =
    rawGrade === "A" || rawGrade === "B" || rawGrade === "C"
      ? rawGrade
      : null;

  const phClassNote =
    typeof payload.phClass === "string" && payload.phClass.trim()
      ? `pH class: ${payload.phClass.trim()}`
      : null;

  const reasonParts = [
    phClassNote,
    !isSensorOk ? `Status: ${statusText}` : null,
    rawGrade === "E" ? "Grade E (out of target range)" : null,
  ].filter(Boolean);

  const telemetry: TelemetrySnapshot = {
    temperature: toFiniteNumber(payload.temp),
    ph: phRounded,
    moisture: toFiniteNumber(payload.moisture),
    nitrogen: toFiniteNumber(payload.n),
    phosphorus: toFiniteNumber(payload.p),
    potassium: toFiniteNumber(payload.k),
  };

  const nextAssessment: Assessment = {
    id: `live-${syncedAtIso}`,
    batchId,
    sampleId: "ESP32-LIVE",
    assessedAt: syncedAtIso,
    validUntil: validUntilIso,
    stage: "assessment",
    inputChecksPassed: isSensorOk && rawGrade !== "E",
    qualityRuleVersion: LIVE_RULE_VERSION,
    result: !isSensorOk
      ? "unavailable"
      : letterGrade
        ? "meets"
        : "does-not-meet",
    reason:
      reasonParts.join(" · ") ||
      "Live ESP32 telemetry from pH, moisture, N, P, and K.",
    letterGrade,
    letterRuleVersion: letterGrade ? LIVE_RULE_VERSION : null,
    telemetry,
  };

  const latestRecordedForBatch = prev.assessments.find(
    (a) => a.batchId === batchId
  );

  const shouldRecordAssessment =
    letterGrade !== null &&
    (!latestRecordedForBatch ||
      latestRecordedForBatch.letterGrade !== letterGrade);

  const updatedAssessments = shouldRecordAssessment
    ? [
        nextAssessment,
        ...prev.assessments.filter((a) => a.assessedAt !== syncedAtIso),
      ].slice(0, 50)
    : prev.assessments.map((a) =>
        latestRecordedForBatch && a.id === latestRecordedForBatch.id
          ? { ...a, validUntil: validUntilIso }
          : a
      );

  return {
    batchId,
    connection: "connected",
    lastSyncAt: syncedAtIso,
    readings,
    machine,
    assessments: updatedAssessments,
  };
}

function useFruitwasteLivePolling(enabled: boolean): MonitoringData {
  const [data, setData] = useState<MonitoringData>(EMPTY_DATA);

  useEffect(() => {
    if (!enabled) return;

    let active = true;
    let controller: AbortController | null = null;

    const poll = async () => {
      controller?.abort();
      controller = new AbortController();

      try {
        const res = await fetch(FIREBASE_LIVE_URL, {
          signal: controller.signal,
          headers: { Accept: "application/json" },
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const json = await res.json();
        if (!active) return;

        const nowIso = new Date().toISOString();
        setData((prev) =>
          mapLivePayloadToMonitoringData(json, prev, nowIso)
        );
      } catch (err) {
        if (!active) return;
        if ((err as { name?: string })?.name === "AbortError") {
          return;
        }
        setData((prev) => ({
          ...prev,
          connection: prev.lastSyncAt ? "offline" : "not-configured",
        }));
      }
    };

    poll();
    const intervalId = setInterval(poll, POLL_INTERVAL_MS);

    return () => {
      active = false;
      controller?.abort();
      clearInterval(intervalId);
    };
  }, [enabled]);

  return data;
}

// ======================================================
// ASSESSMENT HELPERS (HYDRATION-SAFE)
// ======================================================

function formatTime(value: string | null | undefined, mounted = true) {
  if (!value || !Number.isFinite(Date.parse(value))) {
    return "Not available";
  }
  if (!mounted) {
    return value.replace("T", " ").slice(0, 19);
  }
  return new Date(value).toLocaleString();
}

function formatDatePart(value: string, mounted = true) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  if (!mounted) {
    return value.slice(0, 10);
  }
  return new Date(ms).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatTimePart(value: string, mounted = true) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  if (!mounted) {
    return value.slice(11, 19);
  }
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatShortStamp(value: string, mounted = true) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  if (!mounted) {
    return `${value.slice(5, 10)} ${value.slice(11, 16)}`;
  }
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${d.toLocaleTimeString(
    undefined,
    { hour: "2-digit", minute: "2-digit" }
  )}`;
}

function assessmentEligible(
  assessment: Assessment | undefined,
  batchId: string | null,
  at: number | null
) {
  if (!assessment || !batchId || assessment.batchId !== batchId) {
    return false;
  }
  if (typeof at !== "number" || !Number.isFinite(at)) {
    return false;
  }

  return Boolean(
    assessment.sampleId &&
      assessment.qualityRuleVersion &&
      assessment.inputChecksPassed === true &&
      assessment.stage === "assessment" &&
      (assessment.result === "meets" ||
        assessment.result === "does-not-meet") &&
      Date.parse(assessment.assessedAt) <= at &&
      Date.parse(assessment.validUntil) > at
  );
}

function getGrade(
  assessment: Assessment | undefined,
  batchId: string | null,
  approvedVersion: string | null,
  at: number | null
): Grade | null {
  if (
    !assessmentEligible(assessment, batchId, at) ||
    !assessment ||
    !approvedVersion ||
    assessment.letterRuleVersion !== approvedVersion
  ) {
    return null;
  }

  const grade = assessment.letterGrade;

  return grade === "A" || grade === "B" || grade === "C"
    ? grade
    : null;
}

function getGradeColor(grade: Grade | null): string {
  if (grade === "A") return colors.gradeA;
  if (grade === "B") return colors.gradeB;
  if (grade === "C") return colors.gradeC;
  return colors.muted;
}

function getGradeBgColor(grade: Grade | null): string {
  if (grade === "A") return colors.gradeABg;
  if (grade === "B") return colors.gradeBBg;
  if (grade === "C") return colors.gradeCBg;
  return colors.pale;
}

function getGradeYPosition(grade: Grade | null, plotHeight: number): number {
  if (grade === "A") return plotHeight * 0.16;
  if (grade === "B") return plotHeight * 0.5;
  if (grade === "C") return plotHeight * 0.84;
  return plotHeight * 0.92;
}

function getReadinessStatus(
  grade: Grade | null,
  eligible: boolean,
  result: Assessment["result"]
): string {
  if (!eligible || result === "unavailable") {
    return "Unavailable";
  }
  if (grade === "A") return "Ready / Mature";
  if (grade === "B") return "Nearly Ready";
  if (grade === "C") return "Active / Curing";
  return "Needs Review";
}

function isWithinFilterRange(
  assessedAtMs: number,
  filter: HistoryFilter,
  refNowMs: number | null
): boolean {
  if (!Number.isFinite(assessedAtMs)) return false;
  if (typeof refNowMs !== "number" || !Number.isFinite(refNowMs)) {
    return filter === "all" || filter === "A" || filter === "B" || filter === "C";
  }

  const nowDate = new Date(refNowMs);

  if (filter === "today") {
    const startOfDay = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate()
    ).getTime();
    return assessedAtMs >= startOfDay && assessedAtMs <= refNowMs;
  }

  if (filter === "week") {
    const dayOfWeek = nowDate.getDay();
    const startOfWeek = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate() - dayOfWeek
    ).getTime();
    return assessedAtMs >= startOfWeek && assessedAtMs <= refNowMs;
  }

  if (filter === "month") {
    const startOfMonth = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      1
    ).getTime();
    return assessedAtMs >= startOfMonth && assessedAtMs <= refNowMs;
  }

  return true;
}

// ======================================================
// COMPOST BIN ILLUSTRATION
// ======================================================

function CompostIllustration() {
  return (
    <View
      style={styles.art}
      accessible
      accessibilityLabel="Illustration of a compost bin growing a plant"
    >
      <View style={styles.artCircle} />
      <Text style={styles.artSpark}>✳</Text>
      <View style={styles.stem} />
      <View style={styles.leafLeft} />
      <View style={styles.leafRight} />
      <View style={styles.binLid} />

      <View style={styles.bin}>
        <View style={styles.binBadge}>
          <Text style={styles.binMark}>↻</Text>
        </View>

        <Text style={styles.binName}>FRUITWASTE</Text>

        <View style={styles.binGrooves}>
          {[0, 1, 2, 3].map((key) => (
            <View key={key} style={styles.groove} />
          ))}
        </View>
      </View>

      <View style={styles.artLabel}>
        <View style={styles.labelDot} />

        <View>
          <Text style={styles.artLabelTitle}>
            A fresh start for fruit waste.
          </Text>

          <Text style={styles.artLabelText}>
            From scraps to soil.
          </Text>
        </View>
      </View>
    </View>
  );
}

// ======================================================
// ASSESSMENT HISTORY LINE GRAPH & SECTION
// ======================================================

type EnrichedHistoryRow = {
  record: Assessment;
  assessmentNumber: number;
  grade: Grade | null;
  eligible: boolean;
  readiness: string;
  assessedAtMs: number;
};

function AssessmentHistoryLineGraph({
  items,
  selectedId,
  onSelect,
  selectedItem,
  mounted,
  wide,
}: {
  items: EnrichedHistoryRow[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  selectedItem: EnrichedHistoryRow | null;
  mounted: boolean;
  wide: boolean;
}) {
  const plotHeight = 168;
  const stepWidth = wide ? 104 : 84;
  const canvasWidth = Math.max(items.length * stepWidth, 260);

  const points = useMemo(() => {
    return items.map((item, idx) => {
      const x = idx * stepWidth + stepWidth / 2;
      const y = getGradeYPosition(item.grade, plotHeight);
      return { item, x, y };
    });
  }, [items, stepWidth]);

  return (
    <View style={graphStyles.card}>
      <View style={graphStyles.header}>
        <Text style={graphStyles.title}>Assessment History</Text>

        <View style={graphStyles.legendRow}>
          <View style={graphStyles.legendItem}>
            <View
              style={[
                graphStyles.legendSwatch,
                { backgroundColor: colors.gradeA },
              ]}
            />
            <Text style={graphStyles.legendLabel}>Grade A</Text>
          </View>
          <View style={graphStyles.legendItem}>
            <View
              style={[
                graphStyles.legendSwatch,
                { backgroundColor: colors.gradeB },
              ]}
            />
            <Text style={graphStyles.legendLabel}>Grade B</Text>
          </View>
          <View style={graphStyles.legendItem}>
            <View
              style={[
                graphStyles.legendSwatch,
                { backgroundColor: colors.gradeC },
              ]}
            />
            <Text style={graphStyles.legendLabel}>Grade C</Text>
          </View>
        </View>
      </View>

      {items.length === 0 ? (
        <View style={graphStyles.emptyBox}>
          <Text style={monitorStyles.body}>
            No assessment records available for this view yet.
          </Text>
        </View>
      ) : (
        <>
          <View style={graphStyles.chartRow}>
            <View style={[graphStyles.yAxis, { height: plotHeight }]}>
              <Text style={graphStyles.yLabel}>Grade A</Text>
              <Text style={graphStyles.yLabel}>Grade B</Text>
              <Text style={graphStyles.yLabel}>Grade C</Text>
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={graphStyles.scrollPlot}
            >
              <View>
                <View
                  style={[
                    graphStyles.plotCanvas,
                    { width: canvasWidth, height: plotHeight },
                  ]}
                >
                  <View
                    style={[
                      graphStyles.gridLine,
                      { top: plotHeight * 0.16 },
                    ]}
                  />
                  <View
                    style={[
                      graphStyles.gridLine,
                      { top: plotHeight * 0.5 },
                    ]}
                  />
                  <View
                    style={[
                      graphStyles.gridLine,
                      { top: plotHeight * 0.84 },
                    ]}
                  />

                  {points.slice(0, -1).map((curr, idx) => {
                    const next = points[idx + 1];
                    const dx = next.x - curr.x;
                    const dy = next.y - curr.y;
                    const length = Math.hypot(dx, dy);
                    const angleRad = Math.atan2(dy, dx);
                    const midX = (curr.x + next.x) / 2;
                    const midY = (curr.y + next.y) / 2;

                    return (
                      <View
                        key={`seg-${curr.item.record.id}-${next.item.record.id}`}
                        pointerEvents="none"
                        style={[
                          graphStyles.lineSegment,
                          {
                            width: length,
                            left: midX - length / 2,
                            top: midY - 1.5,
                            transform: [
                              { rotate: `${(angleRad * 180) / Math.PI}deg` },
                            ],
                          },
                        ]}
                      />
                    );
                  })}

                  {points.map(({ item, x, y }) => {
                    const active = selectedId === item.record.id;
                    return (
                      <Pressable
                        key={item.record.id}
                        onPress={() =>
                          onSelect(active ? null : item.record.id)
                        }
                        
                        onHoverIn={() => onSelect(item.record.id)}
                        accessibilityRole="button"
                        accessibilityLabel={`Assessment ${item.assessmentNumber}, ${
                          item.grade ? `Grade ${item.grade}` : "No grade"
                        }, ${formatTime(item.record.assessedAt, mounted)}`}
                        style={[
                          graphStyles.markerHitArea,
                          {
                            left: x - 18,
                            top: y - 18,
                          },
                        ]}
                      >
                        <View
                          style={[
                            graphStyles.markerCircle,
                            active && graphStyles.markerCircleActive,
                          ]}
                        />
                      </Pressable>
                    );
                  })}
                </View>

                <View style={[graphStyles.xAxisRow, { width: canvasWidth }]}>
                  {points.map(({ item }) => (
                    <View
                      key={`x-${item.record.id}`}
                      style={[graphStyles.xTick, { width: stepWidth }]}
                    >
                      <Text numberOfLines={1} style={graphStyles.xTickText}>
                        {formatShortStamp(item.record.assessedAt, mounted)}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
            </ScrollView>
          </View>

          <Text style={monitorStyles.small}>
            Tap or hover over a circular marker to view exact date, time,
            and grade.
          </Text>

          {selectedItem && (
            <View style={graphStyles.tooltipCard}>
              <Text style={graphStyles.tooltipTitle}>
                {selectedItem.grade
                  ? `Grade ${selectedItem.grade}`
                  : "Grade unavailable"}{" "}
                · Assessment #{selectedItem.assessmentNumber}
              </Text>
              <Text style={monitorStyles.small}>
                Date & Time:{" "}
                {formatTime(selectedItem.record.assessedAt, mounted)}
              </Text>
              <Text style={monitorStyles.small}>
                Status: {selectedItem.readiness}
              </Text>
            </View>
          )}
        </>
      )}
    </View>
  );
}

function AssessmentHistorySection({
  records,
  batchId,
  approvedLetterRuleVersion,
  now,
  mounted,
  wide,
}: {
  records: Assessment[];
  batchId: string | null;
  approvedLetterRuleVersion: string | null;
  now: number | null;
  mounted: boolean;
  wide: boolean;
}) {
  const [activeFilter, setActiveFilter] = useState<HistoryFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const enrichedChronological = useMemo<EnrichedHistoryRow[]>(() => {
    const asc = records
      .slice()
      .sort((a, b) => Date.parse(a.assessedAt) - Date.parse(b.assessedAt));

    return asc.map((record, idx) => {
      const assessedAtMs = Date.parse(record.assessedAt);
      const validAtTime =
        Number.isFinite(assessedAtMs) &&
        typeof now === "number" &&
        assessedAtMs <= now;
      const grade = validAtTime
        ? getGrade(record, batchId, approvedLetterRuleVersion, assessedAtMs)
        : null;
      const eligible = validAtTime
        ? assessmentEligible(record, batchId, assessedAtMs)
        : false;

      return {
        record,
        assessmentNumber: idx + 1,
        grade,
        eligible,
        readiness: getReadinessStatus(grade, eligible, record.result),
        assessedAtMs,
      };
    });
  }, [records, batchId, approvedLetterRuleVersion, now]);

  const summary = useMemo(() => {
    let totalA = 0;
    let totalB = 0;
    let totalC = 0;

    for (const item of enrichedChronological) {
      if (item.grade === "A") totalA += 1;
      else if (item.grade === "B") totalB += 1;
      else if (item.grade === "C") totalC += 1;
    }

    return {
      total: enrichedChronological.length,
      totalA,
      totalB,
      totalC,
    };
  }, [enrichedChronological]);

  const filteredChronological = useMemo(() => {
    return enrichedChronological.filter((item) => {
      if (activeFilter === "A" || activeFilter === "B" || activeFilter === "C") {
        return item.grade === activeFilter;
      }
      if (
        activeFilter === "today" ||
        activeFilter === "week" ||
        activeFilter === "month"
      ) {
        return isWithinFilterRange(item.assessedAtMs, activeFilter, now);
      }
      return true;
    });
  }, [enrichedChronological, activeFilter, now]);

  const tableRowsNewestFirst = useMemo(() => {
    return filteredChronological.slice().reverse();
  }, [filteredChronological]);

  const selectedItem = useMemo(() => {
    if (!selectedId) return null;
    return (
      filteredChronological.find((item) => item.record.id === selectedId) ??
      null
    );
  }, [filteredChronological, selectedId]);

  return (
    <View style={monitorStyles.card}>
      <Text style={monitorStyles.title}>Assessment history</Text>
      <Text style={monitorStyles.small}>
        Quality grade history and recorded readings for the selected batch.
      </Text>

      <View style={historyStyles.summaryGrid}>
        <View style={historyStyles.summaryCard}>
          <Text style={historyStyles.summaryLabel}>Total Assessments</Text>
          <Text style={historyStyles.summaryValue}>{summary.total}</Text>
        </View>
        <View
          style={[
            historyStyles.summaryCard,
            { backgroundColor: colors.gradeABg },
          ]}
        >
          <Text
            style={[historyStyles.summaryLabel, { color: colors.gradeA }]}
          >
            Total Grade A
          </Text>
          <Text
            style={[historyStyles.summaryValue, { color: colors.gradeA }]}
          >
            {summary.totalA}
          </Text>
        </View>
        <View
          style={[
            historyStyles.summaryCard,
            { backgroundColor: colors.gradeBBg },
          ]}
        >
          <Text
            style={[historyStyles.summaryLabel, { color: colors.gradeB }]}
          >
            Total Grade B
          </Text>
          <Text
            style={[historyStyles.summaryValue, { color: colors.gradeB }]}
          >
            {summary.totalB}
          </Text>
        </View>
        <View
          style={[
            historyStyles.summaryCard,
            { backgroundColor: colors.gradeCBg },
          ]}
        >
          <Text
            style={[historyStyles.summaryLabel, { color: colors.gradeC }]}
          >
            Total Grade C
          </Text>
          <Text
            style={[historyStyles.summaryValue, { color: colors.gradeC }]}
          >
            {summary.totalC}
          </Text>
        </View>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={historyStyles.filterRow}
      >
        {FILTER_OPTIONS.map((opt) => {
          const isActive = activeFilter === opt.key;
          return (
            <Pressable
              key={opt.key}
              onPress={() => {
                setActiveFilter(opt.key);
                setSelectedId(null);
              }}
              accessibilityRole="button"
              style={[
                historyStyles.filterChip,
                isActive && historyStyles.filterChipActive,
              ]}
            >
              <Text
                style={[
                  historyStyles.filterChipText,
                  isActive && historyStyles.filterChipTextActive,
                ]}
              >
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <AssessmentHistoryLineGraph
        items={filteredChronological}
        selectedId={selectedId}
        onSelect={setSelectedId}
        selectedItem={selectedItem}
        mounted={mounted}
        wide={wide}
      />

      <Text style={historyStyles.sectionSubhead}>
        Assessment records ({tableRowsNewestFirst.length})
      </Text>

      {tableRowsNewestFirst.length === 0 ? (
        <Text style={monitorStyles.body}>
          No assessment records to display.
        </Text>
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          style={historyStyles.tableScroll}
        >
          <View style={historyStyles.table}>
            <View style={historyStyles.tableHeaderRow}>
              <Text style={[historyStyles.th, historyStyles.colNum]}>
                Assessment #
              </Text>
              <Text style={[historyStyles.th, historyStyles.colDate]}>
                Date
              </Text>
              <Text style={[historyStyles.th, historyStyles.colTime]}>
                Time
              </Text>
              <Text style={[historyStyles.th, historyStyles.colMetric]}>
                Temperature
              </Text>
              <Text style={[historyStyles.th, historyStyles.colMetric]}>
                pH Level
              </Text>
              <Text style={[historyStyles.th, historyStyles.colMetric]}>
                Moisture Level
              </Text>
              <Text style={[historyStyles.th, historyStyles.colNpk]}>
                NPK (N-P-K)
              </Text>
              <Text style={[historyStyles.th, historyStyles.colGrade]}>
                Grade
              </Text>
              <Text style={[historyStyles.th, historyStyles.colStatus]}>
                Readiness Status
              </Text>
            </View>

            {tableRowsNewestFirst.map((item) => {
              const t = item.record.telemetry;
              const tempText =
                typeof t?.temperature === "number"
                  ? `${t.temperature} °C`
                  : "—";
              const phText =
                typeof t?.ph === "number" ? `${t.ph}` : "—";
              const moistureText =
                typeof t?.moisture === "number"
                  ? `${t.moisture}%`
                  : "—";
              const nText =
                typeof t?.nitrogen === "number" ? `${t.nitrogen}` : "—";
              const pText =
                typeof t?.phosphorus === "number"
                  ? `${t.phosphorus}`
                  : "—";
              const kText =
                typeof t?.potassium === "number"
                  ? `${t.potassium}`
                  : "—";
              const npkText = `${nText} / ${pText} / ${kText}`;

              return (
                <View
                  key={item.record.id}
                  style={historyStyles.tableRow}
                >
                  <Text style={[historyStyles.td, historyStyles.colNum]}>
                    #{item.assessmentNumber}
                  </Text>
                  <Text style={[historyStyles.td, historyStyles.colDate]}>
                    {formatDatePart(item.record.assessedAt, mounted)}
                  </Text>
                  <Text style={[historyStyles.td, historyStyles.colTime]}>
                    {formatTimePart(item.record.assessedAt, mounted)}
                  </Text>
                  <Text
                    style={[historyStyles.td, historyStyles.colMetric]}
                  >
                    {tempText}
                  </Text>
                  <Text
                    style={[historyStyles.td, historyStyles.colMetric]}
                  >
                    {phText}
                  </Text>
                  <Text
                    style={[historyStyles.td, historyStyles.colMetric]}
                  >
                    {moistureText}
                  </Text>
                  <Text style={[historyStyles.td, historyStyles.colNpk]}>
                    {npkText}
                  </Text>
                  <View
                    style={[
                      historyStyles.colGrade,
                      historyStyles.gradeCell,
                    ]}
                  >
                    <View
                      style={[
                        historyStyles.gradeBadge,
                        {
                          backgroundColor: getGradeBgColor(item.grade),
                        },
                      ]}
                    >
                      <Text
                        style={[
                          historyStyles.gradeBadgeText,
                          { color: getGradeColor(item.grade) },
                        ]}
                      >
                        {item.grade ? `Grade ${item.grade}` : "—"}
                      </Text>
                    </View>
                  </View>
                  <Text
                    style={[historyStyles.td, historyStyles.colStatus]}
                  >
                    {item.readiness}
                  </Text>
                </View>
              );
            })}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

// ======================================================
// MONITORING COMPONENT
// ======================================================

function FruitwasteMonitoring({
  data,
  approvedLetterRuleVersion,
  mounted,
  wide,
}: {
  data: MonitoringData;
  approvedLetterRuleVersion: string | null;
  mounted: boolean;
  wide: boolean;
}) {
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);

    return () => clearInterval(timer);
  }, []);

  const records = data.assessments
    .filter((record) => record.batchId === data.batchId)
    .slice()
    .sort(
      (a, b) => Date.parse(b.assessedAt) - Date.parse(a.assessedAt)
    );

  const latest = records[0];

  const validAssessment = assessmentEligible(latest, data.batchId, now);

  const currentGrade = getGrade(
    latest,
    data.batchId,
    approvedLetterRuleVersion,
    now
  );

  const machine = data.machine;

  const machineFresh = Boolean(
    machine &&
      typeof now === "number" &&
      Date.parse(machine.measuredAt) <= now &&
      Date.parse(machine.validUntil) > now
  );

  const connectionLabel =
    data.connection === "connected"
      ? "Connected"
      : data.connection === "offline"
        ? "Offline"
        : "Not configured";

  return (
    <View style={monitorStyles.container}>
      <View style={monitorStyles.card}>
        <Text style={monitorStyles.title}>Batch monitoring</Text>

        <Text style={monitorStyles.body}>
          Batch: {data.batchId ?? "No batch selected"}
        </Text>

        <Text style={monitorStyles.body}>
          Connection: {connectionLabel}
        </Text>

        <Text style={monitorStyles.small}>
          Last synchronization: {formatTime(data.lastSyncAt, mounted)}
        </Text>

        {data.connection === "not-configured" && (
          <Text style={monitorStyles.small}>
            Connect your device and database to receive readings.
          </Text>
        )}

        {data.connection === "offline" && (
          <Text style={monitorStyles.small}>
            Showing retained records. Check each measurement time.
          </Text>
        )}
      </View>

      <View style={monitorStyles.gradeCard}>
        <Text style={monitorStyles.title}>Compost quality grade</Text>

        <Text
          style={monitorStyles.current}
          accessibilityLiveRegion="polite"
        >
          {currentGrade
            ? `Current grade: ${currentGrade}`
            : "Grade unavailable"}
        </Text>

        <View style={monitorStyles.gradeRow}>
          {(["C", "B", "A"] as Grade[]).map((letter) => {
            const active = currentGrade === letter;

            return (
              <View
                key={letter}
                style={[
                  monitorStyles.gradeBox,
                  active && monitorStyles.active,
                ]}
              >
                <Text
                  style={[
                    monitorStyles.letter,
                    active && monitorStyles.white,
                  ]}
                >
                  {letter}
                </Text>

                <Text
                  style={[
                    monitorStyles.gradeLabel,
                    active && monitorStyles.white,
                  ]}
                >
                  {active ? "Current" : "Not current"}
                </Text>
              </View>
            );
          })}
        </View>

        <Text style={monitorStyles.body}>
          {!approvedLetterRuleVersion
            ? "A/B/C grading rules are not configured."
            : !currentGrade
              ? "Waiting for a valid assessment using the approved grading rules."
              : `Grade ${currentGrade} recorded on ${formatTime(
                  latest?.assessedAt,
                  mounted
                )}.`}
        </Text>

        <Text style={monitorStyles.small}>
          Grades can change in either direction. The indicators show
          the current assessment, not a predicted completion time.
        </Text>
      </View>

      <Text style={monitorStyles.title}>Sensor readings</Text>

      <View style={monitorStyles.grid}>
        {CHANNELS.map(([key, label]) => {
          const reading = data.readings[key];

          const valid = Boolean(
            reading &&
              reading.valid &&
              typeof reading.value === "number" &&
              Number.isFinite(reading.value) &&
              reading.unit.trim()
          );

          const age =
            reading && typeof now === "number"
              ? now - Date.parse(reading.measuredAt)
              : NaN;

          const fresh = Boolean(
            reading &&
              Number.isFinite(reading.maxAgeSeconds) &&
              reading.maxAgeSeconds > 0 &&
              age >= 0 &&
              age <= reading.maxAgeSeconds * 1000
          );

          const status = !reading
            ? "No reading"
            : !valid
              ? "Invalid reading or unit"
              : !fresh
                ? "Stale or invalid timestamp"
                : !reading.validated
                  ? "Unvalidated"
                  : "Valid";

          return (
            <View key={key} style={monitorStyles.sensor}>
              <Text style={monitorStyles.label}>{label}</Text>

              <Text style={monitorStyles.value}>
                {valid ? reading!.value : "—"}{" "}
                <Text style={monitorStyles.unit}>
                  {reading?.unit ?? ""}
                </Text>
              </Text>

              <Text style={monitorStyles.small}>{status}</Text>

              <Text style={monitorStyles.small}>
                Measured: {formatTime(reading?.measuredAt, mounted)}
              </Text>
            </View>
          );
        })}
      </View>

      <Text style={monitorStyles.small}>
        N, P and K units must match the validated sensor method.
        Periodic readings keep their original measurement times.
      </Text>

      <View style={monitorStyles.card}>
        <Text style={monitorStyles.title}>Latest sample assessment</Text>

        <Text style={monitorStyles.body}>
          {validAssessment && latest
            ? RESULTS[latest.result]
            : RESULTS.unavailable}
        </Text>

        <Text style={monitorStyles.small}>
          Sample: {latest?.sampleId || "Not available"}
        </Text>

        <Text style={monitorStyles.small}>
          Assessed: {formatTime(latest?.assessedAt, mounted)}
        </Text>

        <Text style={monitorStyles.small}>
          Quality rule:{" "}
          {latest?.qualityRuleVersion || "Not configured"}
        </Text>

        <Text style={monitorStyles.small}>
          {!latest
            ? "Waiting for validated sample measurements."
            : !validAssessment
              ? `Assessment unavailable. ${
                  latest.reason ||
                  "Check sample eligibility, validity, assessment stage, and expiry."
                }`
              : latest.reason}
        </Text>
      </View>

      <View style={monitorStyles.card}>
        <Text style={monitorStyles.title}>Machine status</Text>

        <Text style={monitorStyles.small}>
          {machineFresh
            ? "Latest reported status"
            : "No current machine status"}
        </Text>

        <Text style={monitorStyles.body}>
          Heater command:{" "}
          {machineFresh ? machine?.heaterCommand : "Unknown"}
        </Text>

        <Text style={monitorStyles.body}>
          Heater feedback:{" "}
          {machineFresh
            ? machine?.heaterFeedback ||
              "Not available — operation unconfirmed"
            : "Unknown"}
        </Text>

        <Text style={monitorStyles.body}>
          Mixer command:{" "}
          {machineFresh ? machine?.mixerCommand : "Unknown"}
        </Text>

        <Text style={monitorStyles.body}>
          Mixer feedback:{" "}
          {machineFresh
            ? machine?.mixerFeedback ||
              "Not available — operation unconfirmed"
            : "Unknown"}
        </Text>

        <Text style={monitorStyles.small}>
          Measured: {formatTime(machine?.measuredAt, mounted)}
        </Text>
      </View>

      <AssessmentHistorySection
        records={records}
        batchId={data.batchId}
        approvedLetterRuleVersion={approvedLetterRuleVersion}
        now={now}
        mounted={mounted}
        wide={wide}
      />
    </View>
  );
}

// ======================================================
// MAIN SCREEN
// ======================================================

export default function FruitwasteHome() {
  const { width } = useWindowDimensions();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const wide = mounted ? width >= 820 : false;

  const [monitoring, setMonitoring] = useState(false);

  const monitoringData = useFruitwasteLivePolling(monitoring);

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="dark-content" />

      <View style={[styles.frame, { margin: wide ? 20 : 8 }]}>
        <View style={styles.announcement}>
          <Text style={styles.announcementText}>
            LESS WASTE. MORE GROWTH.
          </Text>
        </View>

        <ScrollView
          key={monitoring ? "monitoring" : "home"}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          <View
            style={[
              styles.content,
              { paddingHorizontal: wide ? 48 : 20 },
            ]}
          >
            <View style={styles.nav}>
              <Pressable
                onPress={() => setMonitoring(false)}
                accessibilityRole="button"
                accessibilityLabel="Fruitwaste home"
                style={styles.brand}
              >
                <View style={styles.logo}>
                  <Text style={styles.logoText}>↻</Text>
                </View>

                <Text style={styles.brandText}>
                  Fruitwaste
                  <Text style={styles.brandDot}>.</Text>
                </Text>
              </Pressable>

              {wide && (
                <Text style={styles.navCaption}>
                  Small scraps. Big possibilities.
                </Text>
              )}
            </View>

            {monitoring ? (
              <View style={styles.dashboard}>
                <Pressable
                  onPress={() => setMonitoring(false)}
                  accessibilityRole="button"
                  style={styles.backButton}
                >
                  <Text style={styles.backText}>
                    ← Back to overview
                  </Text>
                </Pressable>

                <Text style={styles.eyebrow}>
                  YOUR COMPOST, AT A GLANCE
                </Text>

                <Text
                  style={[
                    styles.heading,
                    { fontSize: wide ? 48 : 34 },
                  ]}
                >
                  Monitoring
                </Text>

                <Text style={styles.description}>
                  Follow your compost conditions, quality assessments,
                  and machine status.
                </Text>

                <FruitwasteMonitoring
                  data={monitoringData}
                  approvedLetterRuleVersion={
                    APPROVED_LETTER_RULE_VERSION
                  }
                  mounted={mounted}
                  wide={wide}
                />
              </View>
            ) : (
              <>
                <View
                  style={[
                    styles.hero,
                    {
                      flexDirection: wide ? "row" : "column",
                      paddingTop: wide ? 44 : 24,
                    },
                  ]}
                >
                  <View
                    style={[styles.heroCopy, wide && { flex: 1 }]}
                  >
                    <Text style={styles.eyebrow}>
                      MEET FRUITWASTE
                    </Text>

                    <Text
                      style={[
                        styles.heading,
                        {
                          fontSize: wide ? 62 : 43,
                          lineHeight: wide ? 68 : 49,
                        },
                      ]}
                    >
                      Good things{"\n"}
                      grow from{"\n"}
                      <Text style={styles.highlight}>
                        fruit waste.
                      </Text>
                    </Text>

                    <Text style={styles.description}>
                      Give your fruit scraps a second life. Keep an
                      eye on your compost and grow a greener tomorrow,
                      one batch at a time.
                    </Text>

                    <View style={styles.smallNote}>
                      <View style={styles.noteDot} />

                      <Text style={styles.smallNoteText}>
                        Made for smarter composting
                      </Text>
                    </View>
                  </View>

                  <View
                    style={[styles.artColumn, wide && { flex: 1 }]}
                  >
                    <CompostIllustration />
                  </View>
                </View>

                <View style={styles.ctaSection}>
                  <Pressable
                    onPress={() => setMonitoring(true)}
                    accessibilityRole="button"
                    accessibilityHint="Opens the compost monitoring screen"
                    style={({ pressed }) => [
                      styles.primaryButton,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.primaryButtonText}>
                      Start Monitoring
                    </Text>

                    <Text style={styles.buttonArrow}>↗</Text>
                  </Pressable>

                  <Text style={styles.ctaCaption}>
                    A little care. A healthier harvest.
                  </Text>
                </View>

                <View
                  style={[
                    styles.features,
                    {
                      flexDirection: wide ? "row" : "column",
                    },
                  ]}
                >
                  {[
                    [
                      "01",
                      "Follow your compost",
                      "Keep temperature and moisture in view.",
                    ],
                    [
                      "02",
                      "Understand its quality",
                      "See the quality assessment for your batch.",
                    ],
                    [
                      "03",
                      "Track your machine",
                      "Check heating, mixing, and recorded operating status.",
                    ],
                  ].map(([number, title, description]) => (
                    <View
                      key={number}
                      style={[styles.feature, wide && { flex: 1 }]}
                    >
                      <Text style={styles.featureNumber}>
                        {number}
                      </Text>

                      <Text style={styles.featureTitle}>
                        {title}
                      </Text>

                      <Text style={styles.featureDescription}>
                        {description}
                      </Text>
                    </View>
                  ))}
                </View>
              </>
            )}

            <View style={styles.footer}>
              <Text style={styles.footerText}>
                Fruitwaste · From scraps to soil.
              </Text>
            </View>
          </View>
        </ScrollView>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: colors.lime,
  },
  frame: {
    flex: 1,
    backgroundColor: colors.white,
    overflow: "hidden",
  },
  announcement: {
    backgroundColor: colors.green,
    paddingVertical: 10,
    paddingHorizontal: 16,
    alignItems: "center",
  },
  announcementText: {
    color: colors.lime,
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 2,
  },
  scrollContent: {
    flexGrow: 1,
  },
  content: {
    width: "100%",
    maxWidth: 1200,
    alignSelf: "center",
  },
  nav: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 24,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  brand: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    minHeight: 44,
  },
  logo: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: colors.lime,
    alignItems: "center",
    justifyContent: "center",
  },
  logoText: {
    fontSize: 28,
    lineHeight: 32,
    color: colors.green,
    fontWeight: "700",
  },
  brandText: {
    color: colors.ink,
    fontSize: 23,
    fontWeight: "800",
    letterSpacing: -0.8,
  },
  brandDot: {
    color: "#78A846",
  },
  navCaption: {
    fontSize: 12,
    color: colors.muted,
  },
  hero: {
    alignItems: "center",
    gap: 24,
  },
  heroCopy: {
    width: "100%",
  },
  eyebrow: {
    color: colors.green,
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 2,
    marginBottom: 18,
  },
  heading: {
    color: colors.ink,
    fontWeight: "800",
    letterSpacing: -1.8,
  },
  highlight: {
    color: "#517B30",
  },
  description: {
    color: colors.muted,
    fontSize: 16,
    lineHeight: 26,
    marginTop: 20,
    maxWidth: 420,
  },
  smallNote: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 24,
  },
  noteDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: "#7BA64A",
  },
  smallNoteText: {
    fontSize: 12,
    color: colors.green,
  },
  artColumn: {
    width: "100%",
    alignItems: "center",
  },
  art: {
    width: "100%",
    maxWidth: 390,
    height: 370,
    alignItems: "center",
    justifyContent: "center",
  },
  artCircle: {
    position: "absolute",
    width: 265,
    height: 290,
    backgroundColor: colors.lime,
    borderRadius: 130,
    transform: [{ rotate: "-12deg" }],
  },
  artSpark: {
    position: "absolute",
    top: 35,
    right: 16,
    fontSize: 46,
    color: colors.green,
  },
  stem: {
    position: "absolute",
    top: 50,
    width: 6,
    height: 88,
    backgroundColor: colors.green,
    borderRadius: 5,
  },
  leafLeft: {
    position: "absolute",
    top: 49,
    marginLeft: -40,
    width: 53,
    height: 28,
    backgroundColor: "#80A648",
    borderTopLeftRadius: 30,
    borderBottomRightRadius: 30,
    transform: [{ rotate: "24deg" }],
  },
  leafRight: {
    position: "absolute",
    top: 33,
    marginLeft: 44,
    width: 57,
    height: 31,
    backgroundColor: colors.green,
    borderTopRightRadius: 32,
    borderBottomLeftRadius: 32,
    transform: [{ rotate: "-22deg" }],
  },
  bin: {
    width: 170,
    height: 184,
    backgroundColor: colors.green,
    borderBottomLeftRadius: 26,
    borderBottomRightRadius: 26,
    alignItems: "center",
    paddingTop: 24,
    marginTop: 30,
    borderWidth: 3,
    borderColor: "#1B3E2C",
  },
  binLid: {
    position: "absolute",
    top: 99,
    width: 192,
    height: 22,
    backgroundColor: "#3B654A",
    borderRadius: 8,
    zIndex: 1,
  },
  binBadge: {
    width: 60,
    height: 60,
    backgroundColor: colors.lime,
    borderRadius: 30,
    alignItems: "center",
    justifyContent: "center",
  },
  binMark: {
    fontSize: 48,
    lineHeight: 56,
    color: colors.green,
    fontWeight: "700",
  },
  binName: {
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 2,
    color: colors.lime,
    marginTop: 14,
  },
  binGrooves: {
    flexDirection: "row",
    gap: 19,
    marginTop: 14,
  },
  groove: {
    width: 4,
    height: 28,
    backgroundColor: "#426B50",
    borderRadius: 2,
  },
  artLabel: {
    position: "absolute",
    bottom: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: 12,
    padding: 15,
  },
  labelDot: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: colors.lime,
    borderWidth: 7,
    borderColor: "#527A40",
  },
  artLabelTitle: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.green,
  },
  artLabelText: {
    fontSize: 11,
    color: colors.muted,
    marginTop: 4,
  },
  ctaSection: {
    alignItems: "center",
    paddingTop: 30,
    paddingBottom: 42,
  },
  primaryButton: {
    backgroundColor: colors.lime,
    minHeight: 58,
    paddingHorizontal: 28,
    paddingVertical: 16,
    borderRadius: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 24,
  },
  buttonPressed: {
    opacity: 0.75,
    transform: [{ scale: 0.98 }],
  },
  primaryButtonText: {
    color: colors.ink,
    fontSize: 17,
    fontWeight: "800",
  },
  buttonArrow: {
    color: colors.green,
    fontSize: 24,
  },
  ctaCaption: {
    color: colors.muted,
    fontSize: 12,
    marginTop: 12,
  },
  features: {
    borderTopWidth: 1,
    borderTopColor: colors.line,
    paddingTop: 26,
    gap: 24,
  },
  feature: {
    paddingBottom: 8,
  },
  featureNumber: {
    color: "#527A40",
    fontSize: 11,
    fontWeight: "700",
    marginBottom: 10,
  },
  featureTitle: {
    color: colors.ink,
    fontSize: 15,
    fontWeight: "700",
    marginBottom: 7,
  },
  featureDescription: {
    color: colors.muted,
    fontSize: 13,
    lineHeight: 21,
  },
  footer: {
    paddingVertical: 26,
    alignItems: "center",
    marginTop: 20,
  },
  footerText: {
    color: colors.muted,
    fontSize: 11,
  },
  dashboard: {
    paddingTop: 24,
  },
  backButton: {
    alignSelf: "flex-start",
    minHeight: 44,
    justifyContent: "center",
    marginBottom: 24,
  },
  backText: {
    color: colors.green,
    fontSize: 14,
    fontWeight: "600",
  },
});

const monitorStyles = StyleSheet.create({
  container: {
    marginTop: 24,
    gap: 16,
  },
  card: {
    backgroundColor: colors.white,
    borderColor: colors.line,
    borderWidth: 1,
    borderRadius: 16,
    padding: 20,
    gap: 10,
  },
  gradeCard: {
    backgroundColor: colors.pale,
    borderRadius: 16,
    padding: 20,
    gap: 14,
  },
  title: {
    fontSize: 18,
    fontWeight: "700",
    color: colors.green,
  },
  current: {
    fontSize: 23,
    fontWeight: "800",
    color: colors.green,
  },
  body: {
    fontSize: 14,
    lineHeight: 22,
    color: "#43574B",
  },
  small: {
    fontSize: 12,
    lineHeight: 19,
    color: colors.muted,
  },
  gradeRow: {
    flexDirection: "row",
    gap: 10,
  },
  gradeBox: {
    flex: 1,
    paddingVertical: 16,
    backgroundColor: colors.white,
    borderRadius: 12,
    alignItems: "center",
  },
  active: {
    backgroundColor: colors.green,
  },
  letter: {
    fontSize: 32,
    fontWeight: "800",
    color: colors.green,
  },
  gradeLabel: {
    fontSize: 11,
    color: colors.muted,
    marginTop: 4,
  },
  white: {
    color: colors.white,
  },
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
  },
  sensor: {
    flexGrow: 1,
    flexBasis: 180,
    padding: 18,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: 14,
    backgroundColor: colors.white,
    gap: 6,
  },
  label: {
    fontSize: 13,
    fontWeight: "700",
    color: colors.ink,
  },
  value: {
    fontSize: 22,
    fontWeight: "800",
    color: colors.green,
  },
  unit: {
    fontSize: 13,
    fontWeight: "600",
    color: colors.muted,
  },
});

const graphStyles = StyleSheet.create({
  card: {
    backgroundColor: colors.pale,
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: colors.line,
    gap: 12,
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  title: {
    fontSize: 15,
    fontWeight: "800",
    color: colors.ink,
  },
  legendRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 12,
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  legendSwatch: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  legendLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: colors.muted,
  },
  emptyBox: {
    paddingVertical: 20,
    alignItems: "center",
  },
  chartRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  yAxis: {
    width: 58,
    justifyContent: "space-between",
    paddingVertical: 14,
    paddingRight: 6,
    borderRightWidth: 1,
    borderRightColor: colors.line,
  },
  yLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: colors.muted,
  },
  scrollPlot: {
    flex: 1,
  },
  plotCanvas: {
    position: "relative",
    backgroundColor: colors.white,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.line,
  },
  gridLine: {
    position: "absolute",
    left: 0,
    right: 0,
    height: 1,
    backgroundColor: colors.line,
  },
  lineSegment: {
    position: "absolute",
    height: 3,
    backgroundColor: colors.teal,
    borderRadius: 2,
  },
  markerHitArea: {
    position: "absolute",
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  markerCircle: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: colors.teal,
    borderWidth: 2,
    borderColor: colors.white,
  },
  markerCircleActive: {
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: colors.teal,
    borderWidth: 3,
    borderColor: colors.tealSoft,
  },
  xAxisRow: {
    flexDirection: "row",
    marginTop: 6,
  },
  xTick: {
    alignItems: "center",
    paddingHorizontal: 4,
  },
  xTickText: {
    fontSize: 10,
    fontWeight: "600",
    color: colors.muted,
  },
  tooltipCard: {
    backgroundColor: colors.white,
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: colors.line,
    gap: 3,
  },
  tooltipTitle: {
    fontSize: 13,
    fontWeight: "800",
    color: colors.teal,
  },
});

const historyStyles = StyleSheet.create({
  summaryGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
    marginTop: 4,
  },
  summaryCard: {
    flexGrow: 1,
    flexBasis: 130,
    backgroundColor: colors.pale,
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: colors.line,
    gap: 4,
  },
  summaryLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: colors.muted,
  },
  summaryValue: {
    fontSize: 22,
    fontWeight: "800",
    color: colors.green,
  },
  filterRow: {
    flexDirection: "row",
    gap: 8,
    paddingVertical: 4,
  },
  filterChip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: colors.pale,
    borderWidth: 1,
    borderColor: colors.line,
  },
  filterChipActive: {
    backgroundColor: colors.green,
    borderColor: colors.green,
  },
  filterChipText: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.ink,
  },
  filterChipTextActive: {
    color: colors.white,
  },
  sectionSubhead: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.ink,
    marginTop: 4,
  },
  tableScroll: {
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: 12,
  },
  table: {
    minWidth: 880,
    backgroundColor: colors.white,
  },
  tableHeaderRow: {
    flexDirection: "row",
    backgroundColor: colors.pale,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
    paddingVertical: 10,
    paddingHorizontal: 8,
  },
  tableRow: {
    flexDirection: "row",
    alignItems: "center",
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
    paddingVertical: 10,
    paddingHorizontal: 8,
  },
  th: {
    fontSize: 11,
    fontWeight: "800",
    color: colors.green,
  },
  td: {
    fontSize: 12,
    color: colors.ink,
  },
  colNum: {
    width: 92,
  },
  colDate: {
    width: 104,
  },
  colTime: {
    width: 96,
  },
  colMetric: {
    width: 102,
  },
  colNpk: {
    width: 112,
  },
  colGrade: {
    width: 90,
  },
  colStatus: {
    width: 140,
  },
  gradeCell: {
    justifyContent: "center",
  },
  gradeBadge: {
    alignSelf: "flex-start",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  gradeBadgeText: {
    fontSize: 11,
    fontWeight: "800",
  },
});