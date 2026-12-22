/**
 * The "Save data" card (simplify-saving-data, design decision 2): where the values go, which file, which values,
 * which column each goes to, and one example row. It is the session's own state (`session.saving`), so it
 * survives a closed panel. The file waits in the session's slot on this device; a new Sheet is made only when the
 * user confirms.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { BuilderSavingDestination, BuilderSessionStatus } from "../../../lib/protocol";
import {
  loadDraftChoice,
  saveDraftChoice,
  DRAFT_CHOICE_STEP,
  type GoogleChoice,
} from "../../../google/choice";
import {
  chooseSheet,
  connect,
  createFor,
  isConnected,
  pickFor,
  addNamesToSheet,
  readColumns,
  saveMatching,
  type GooglePanelDeps,
  type SheetColumns,
} from "../../../google/panel";
import * as api from "../api";
import { googleEnabled, realGoogleDeps } from "../google-access";
import { CONNECT_EXPLAINER } from "../google-logic";
import {
  CLOSED_PAGE_NOTE,
  CSV_ONLY_NOTE,
  DESTINATION_LABELS,
  NEW_SHEET_NOTE,
  WHEN_REAL_ROWS,
  matchingReady,
  SUGGEST_MATCHING_LABEL,
  SUGGEST_MATCHING_NOTE,
  VERDICT_NOTES,
  sheetVerdict,
  matchingState,
  perLine,
  startMatching,
} from "../saving-logic";
import { ColumnMatching } from "./ColumnMatching";
import type { RunBuilderAction } from "./BuilderSteps";

export interface SavingAccess {
  enabled(): boolean;
  deps(): GooglePanelDeps;
}

export const realSavingAccess: SavingAccess = { enabled: googleEnabled, deps: realGoogleDeps };

const SLOT = { stepId: DRAFT_CHOICE_STEP };

/** The AI-led card asks for the place by naming what is to be kept (add-ai-led-building design decision 7). */
export function savingQuestion(values: ReadonlyArray<{ column: string; ticked: boolean }>): string {
  const names = values.filter((value) => value.ticked).map((value) => value.column.replace(/_+/g, " "));
  const list = names.length < 2 ? (names[0] ?? "the values") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `Where should I save ${list}?`;
}

export function SavingCard({
  session,
  busy,
  run,
  access = realSavingAccess,
}: {
  session: BuilderSessionStatus;
  busy: boolean;
  run: RunBuilderAction;
  access?: SavingAccess;
}) {
  const saving = session.saving;
  const workflowId = session.workflowId;
  const google = access.enabled();
  const [choice, setChoice] = useState<GoogleChoice | undefined>(undefined);
  const [columns, setColumns] = useState<SheetColumns | null>(null);
  const [matching, setMatching] = useState<Record<string, string>>({});
  const [note, setNote] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [working, setWorking] = useState(false);
  const [suggested, setSuggested] = useState<Record<string, string> | null>(null);
  const [tabs, setTabs] = useState(false);
  const [connected, setConnected] = useState<boolean | null>(null);
  const made = useRef<{ name: string; header: string; choice: GoogleChoice } | null>(null);

  const destination: BuilderSavingDestination = saving?.destination ?? "csv";
  const wantsSheet = destination === "existing_sheet";
  const wantsDoc = destination === "google_doc";
  const fileKind = wantsSheet ? "google_sheet" : wantsDoc ? "google_doc" : null;
  const stepNames = saving?.columns ?? [];
  const stepKey = stepNames.join("\u0001");

  const reload = useCallback(async (): Promise<void> => {
    setChoice(await loadDraftChoice(workflowId));
  }, [workflowId]);

  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    if (!google) return;
    let alive = true;
    void isConnected(access.deps()).then((answer) => {
      if (alive) setConnected(answer);
    });
    return () => {
      alive = false;
    };
  }, [google, access]);
  // The page the file is chosen on answers through the background into the slot: look again while it is awaited.
  useEffect(() => {
    if (!asked) return;
    const timer = setInterval(() => void reload(), 1500);
    return () => clearInterval(timer);
  }, [asked, reload]);

  const usable = choice !== undefined && choice.kind === fileKind ? choice : undefined;
  const fileId = usable?.fileId;
  const sheetTitle = usable?.sheetTitle;

  const readNames = useCallback(async (): Promise<void> => {
    if (usable === undefined || usable.kind !== "google_sheet") {
      setColumns(null);
      return;
    }
    const read = await readColumns(access.deps(), usable);
    if (!read.ok) {
      setNote(read.error);
      setColumns(null);
      return;
    }
    setNote(null);
    setColumns(read.value);
    setMatching(startMatching(stepNames, read.value.header, usable.columns));
  }, [fileId, sheetTitle, stepKey, wantsSheet]);

  useEffect(() => {
    if (wantsSheet) void readNames();
  }, [readNames, wantsSheet]);

  // The matching is kept in the choice, on this device only.
  useEffect(() => {
    if (!wantsSheet || usable === undefined || columns === null) return;
    void saveMatching(workflowId, DRAFT_CHOICE_STEP, matching);
  }, [matching, wantsSheet, usable, columns, workflowId]);

  if (saving === null || saving === undefined) return null;

  const set = (
    patch: Parameters<typeof api.builderSaving>[0] extends infer T
      ? T extends { do: "set"; patch: infer P }
        ? P
        : never
      : never,
  ): void => void run(() => api.builderSaving({ do: "set", patch }));

  /** Google must be connected first, and the permission prompt needs the live click: it is asked before any await. */
  const withAccess = async (action: () => Promise<void>): Promise<void> => {
    const deps = access.deps();
    const permission = deps.requestIdentity?.() ?? Promise.resolve(true);
    setWorking(true);
    setNote(null);
    try {
      if ((await permission) === false) {
        setNote(
          "Google was not connected. Nothing was changed, and a CSV file can be chosen instead.",
        );
        return;
      }
      if (!(await isConnected(deps))) {
        // The permission was asked in this click already: Chrome refuses a second prompt after the awaits.
        const outcome = await connect(deps, permission);
        if (!outcome.ok) {
          setNote(`${outcome.error} A CSV file can be chosen instead.`);
          return;
        }
      }
      setConnected(true);
      await action();
    } finally {
      await reload();
      setWorking(false);
    }
  };

  const connectNow = (): void => void withAccess(async () => {});

  const left = saving.values.filter((value) => !value.ticked).map((value) => value.column);
  const state = columns === null ? null : matchingState(stepNames, columns.header, matching, left);
  const fileName =
    destination === "new_sheet"
      ? saving.name.trim()
      : destination === "csv"
        ? saving.name.trim()
        : (usable?.name ?? "");
  const hasValues = saving.columns.length > 0;
  const fileReady =
    destination === "csv"
      ? saving.name.trim() !== ""
      : destination === "new_sheet"
        ? saving.name.trim() !== ""
        : usable !== undefined || (wantsDoc && saving.name.trim() !== "");
  const matchReady =
    !wantsSheet ||
    (state !== null &&
      (columns?.header.every((name) => name.trim() === "") === true || matchingReady(state)));
  const ready = hasValues && fileReady && matchReady && !busy && !working;

  const confirm = async (): Promise<void> => {
    if (destination === "new_sheet" || (wantsDoc && usable === undefined)) {
      await withAccess(async () => {
        const kind = destination === "new_sheet" ? "google_sheet" : "google_doc";
        const header = saving.columns.join("\u0001");
        const name = saving.name.trim();
        let file =
          made.current !== null &&
          made.current.name === name &&
          made.current.header === header &&
          made.current.choice.kind === kind
            ? made.current.choice
            : undefined;
        if (file === undefined) {
          const created = await createFor(
            access.deps(),
            workflowId,
            { ...SLOT, kind, saveAs: name },
            name,
            kind === "google_sheet" ? saving.columns : undefined,
          );
          if (!created.ok) {
            setNote(created.error);
            return;
          }
          file = created.choice;
          made.current = { name, header, choice: file };
        } else {
          await saveDraftChoice(workflowId, file);
        }
        await run(() => api.builderSaving({ do: "confirm" }));
      });
      return;
    }
    await run(() => api.builderSaving({ do: "confirm" }));
  };

  const addNames = async (): Promise<void> => {
    if (usable === undefined) return;
    setWorking(true);
    const added = await addNamesToSheet(access.deps(), usable, stepNames);
    setWorking(false);
    if (!added.ok) {
      setNote(added.error);
      return;
    }
    await readNames();
  };

  /** Only a press sends anything: the Sheet's header names, the step's column names and the goal. */
  const suggest = async (): Promise<void> => {
    if (columns === null) return;
    setWorking(true);
    const answer = await api.builderSuggestMatching(
      columns.header.filter((name) => name.trim() !== ""),
      stepNames,
    );
    setWorking(false);
    if (!answer.ok || answer.matching === undefined) {
      setNote(answer.error ?? "The AI could not suggest a matching. Choose the columns yourself.");
      return;
    }
    setNote(null);
    setSuggested(answer.matching);
    setMatching(answer.matching);
  };

  const choose = (): void =>
    void withAccess(async () => {
      await pickFor(access.deps(), workflowId, {
        ...SLOT,
        kind: wantsDoc ? "google_doc" : "google_sheet",
        saveAs: "",
      });
      setAsked(true);
    });

  const destinations: BuilderSavingDestination[] = google
    ? ["new_sheet", "existing_sheet", "google_doc", "csv"]
    : ["csv"];
  return (
    <section className="card saving" aria-label="Save data" data-saving-card>
      <h2 className="section-title">{session.led !== undefined ? savingQuestion(saving.values) : saving.changing ? "Change what is saved" : "Save data"}</h2>
      <p className="muted" data-per-line>
        {perLine(saving.perItem)}
      </p>

      {google ? (
        <fieldset className="saving__where" data-saving-where>
          <legend>Where do the values go?</legend>
          {destinations.map((option) => (
            <label key={option} className="radio-row">
              <input
                type="radio"
                name="saving-where"
                value={option}
                checked={destination === option}
                disabled={busy}
                onChange={() => set({ destination: option })}
              />
              <span>{DESTINATION_LABELS[option]}</span>
            </label>
          ))}
        </fieldset>
      ) : (
        <p className="muted" data-csv-only>
          {CSV_ONLY_NOTE}
        </p>
      )}

      {google && destination !== "csv" && connected === false && (
        <div className="notice" data-google-connect-line>
          <p>Google is not connected. {CONNECT_EXPLAINER}</p>
          <div className="actions">
            <button
              type="button"
              className="btn btn--small"
              data-saving-connect
              disabled={busy || working}
              onClick={connectNow}
            >
              Connect Google
            </button>
          </div>
        </div>
      )}

      {(destination === "new_sheet" || destination === "csv" || wantsDoc) && (
        <label>
          {destination === "csv"
            ? "File name"
            : destination === "new_sheet"
              ? "Name of the new Sheet"
              : "Name of a new Doc (or choose one you have)"}
          <input
            type="text"
            className="field-input"
            data-saving-name
            value={saving.name}
            disabled={busy}
            onChange={(event) => set({ name: event.target.value })}
          />
        </label>
      )}
      {destination === "new_sheet" && <p className="muted">{NEW_SHEET_NOTE}</p>}

      {(wantsSheet || wantsDoc) && (
        <div className="saving__file" data-saving-file>
          {usable !== undefined ? (
            <p data-chosen-file>
              {wantsSheet ? "Sheet" : "Doc"}: <strong>“{usable.name}”</strong>
              {usable.sheetTitle !== undefined ? `, sheet “${usable.sheetTitle}”` : ""}
            </p>
          ) : (
            <p className="muted" data-no-file>
              {asked ? CLOSED_PAGE_NOTE : `No ${wantsSheet ? "Sheet" : "Doc"} is chosen yet.`}
            </p>
          )}
          <div className="actions">
            <button
              type="button"
              className="btn btn--small"
              data-choose-file
              disabled={busy || working}
              onClick={choose}
            >
              {usable === undefined
                ? `Choose a ${wantsSheet ? "Sheet" : "Doc"}`
                : `Choose another ${wantsSheet ? "Sheet" : "Doc"}`}
            </button>
            {wantsSheet && usable !== undefined && columns !== null && columns.tabs.length > 1 && (
              <button
                type="button"
                className="btn btn--small"
                data-choose-sheet
                disabled={busy || working}
                onClick={() => setTabs((was) => !was)}
              >
                Choose the sheet
              </button>
            )}
          </div>
          {wantsSheet &&
            usable !== undefined &&
            columns !== null &&
            columns.tabs.length > 1 &&
            (tabs || usable.sheetTitle === undefined) && (
              <fieldset data-sheet-choice>
                <legend>Which sheet of “{usable.name}”?</legend>
                {columns.tabs.map((tab) => (
                  <label key={tab.sheetId} className="radio-row">
                    <input
                      type="radio"
                      name="saving-sheet"
                      checked={usable.sheetId === tab.sheetId}
                      onChange={() =>
                        void chooseSheet(workflowId, DRAFT_CHOICE_STEP, {
                          sheetId: tab.sheetId,
                          sheetTitle: tab.title,
                        }).then(reload)
                      }
                    />
                    <span>{tab.title}</span>
                  </label>
                ))}
              </fieldset>
            )}
          {connected !== false && <p className="muted">{CONNECT_EXPLAINER}</p>}
        </div>
      )}

      <fieldset className="saving__values" data-saving-values>
        <legend>What is saved</legend>
        {saving.values.map((value) => (
          <div key={value.id} className="radio-row">
            <label>
              <input
                type="checkbox"
                checked={value.ticked}
                disabled={busy}
                data-tick={value.id}
                onChange={(event) =>
                  set({
                    ticked: saving.values
                      .filter((other) =>
                        other.id === value.id ? event.target.checked : other.ticked,
                      )
                      .map((other) => other.id),
                  })
                }
              />
              <span>
                {value.kind === "address"
                  ? "The address of the page"
                  : value.kind === "date"
                    ? "The date of the run"
                    : value.column}
              </span>
            </label>
            {wantsSheet && value.ticked && (session.led === undefined || usable !== undefined) && (
              <label className="saving__overwrite">
                <input
                  type="checkbox"
                  checked={value.overwrite === true}
                  disabled={busy}
                  data-overwrite={value.id}
                  onChange={(event) =>
                    set({
                      overwrite: saving.values
                        .filter((other) =>
                          other.id === value.id ? event.target.checked : other.overwrite === true,
                        )
                        .map((other) => other.id),
                    })
                  }
                />
                <span>May replace a filled cell</span>
              </label>
            )}
          </div>
        ))}
        {!hasValues && <p className="muted">Tick at least one value.</p>}
      </fieldset>

      {wantsSheet && usable !== undefined && columns !== null && hasValues && (
        <>
          <p className="muted" data-sheet-verdict={sheetVerdict(stepNames, columns.header)}>
            {VERDICT_NOTES[sheetVerdict(stepNames, columns.header)]}
          </p>
          {sheetVerdict(stepNames, columns.header) === "different" && (
            <div className="actions">
              <button type="button" className="btn btn--small" data-add-names disabled={busy || working} onClick={() => void addNames()}>
                Add the names at the end of the first row
              </button>
              <button type="button" className="btn btn--small" data-choose-another disabled={busy || working} onClick={choose}>
                Choose another file
              </button>
              <button type="button" className="btn btn--small" data-suggest-matching disabled={busy || working} onClick={() => void suggest()}>
                {SUGGEST_MATCHING_LABEL}
              </button>
              <p className="muted" data-suggest-note>
                {SUGGEST_MATCHING_NOTE}
              </p>
              {suggested !== null && (
                <p className="muted" data-suggested>
                  The AI's suggestion is filled in below. Change it if it is wrong.
                </p>
              )}
            </div>
          )}
          <ColumnMatching
            values={stepNames}
            header={columns.header}
            matching={matching}
            onChange={setMatching}
            onReread={() => void readNames()}
            disabled={busy || working}
          />
        </>
      )}

      {hasValues && (session.led === undefined || fileReady) && (
        <div className="saving__example" data-example-row>
          <p className="muted">Example row{fileName !== "" ? ` for “${fileName}”` : ""}:</p>
          <table className="saving__table">
            <thead>
              <tr>
                {saving.example.map((cell) => (
                  <th key={cell.column}>
                    {wantsSheet && matching[cell.column] !== undefined
                      ? matching[cell.column]
                      : cell.column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                {saving.example.map((cell) => (
                  <td key={cell.column}>{cell.value === "" ? "—" : cell.value}</td>
                ))}
              </tr>
            </tbody>
          </table>
          <p className="muted">{WHEN_REAL_ROWS}</p>
        </div>
      )}

      {(note !== null || saving.problem !== null) && (
        <p className="notice notice--warn" role="alert" data-saving-note>
          {note ?? saving.problem}
        </p>
      )}

      <div className="actions">
        <button
          type="button"
          className="btn btn--primary"
          data-saving-confirm
          disabled={!ready}
          onClick={() => void confirm()}
        >
          {saving.changing ? "Save the change" : "Save data"}
        </button>
        <button
          type="button"
          className="btn"
          data-saving-cancel
          disabled={busy || working}
          onClick={() => void run(() => api.builderSaving({ do: "close" }))}
        >
          Cancel
        </button>
      </div>
    </section>
  );
}
