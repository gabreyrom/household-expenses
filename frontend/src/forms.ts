import { ApiError, isUncertain, SessionEnded } from "./api.ts";
import { closeSheet, h, notify, whenSheetCloses } from "./dom.ts";
import { loadAll } from "./state.ts";

/** Sends one prepared change. Calling it again repeats exactly the same request. */
export type Send = () => Promise<unknown>;

/**
 * Handles saving for every form that changes data:
 * - only one request at a time;
 * - after a refusal, the fields stay editable, because nothing was saved;
 * - after an unclear result, the fields are locked and "Try again" repeats the
 *   same request with the same ID, which the server recognizes if it was saved;
 * - if the form was dismissed meanwhile, its answer never touches a newer sheet.
 */
export function saveOnSubmit(form: HTMLFormElement, options: {
  /** Validates and freezes the request. Returns null after showing a problem. */
  prepare: (showError: (message: string) => void) => Send | null;
  saved: string;
  /** Handles a refusal itself, for example by asking for a confirmation. */
  refused?: (error: ApiError) => boolean;
}) {
  const submit = form.querySelector<HTMLButtonElement>("button.primary")!;
  const label = submit.textContent!;
  const error = h("small", { class: "danger error", role: "alert" });
  submit.before(error);
  let pending: Send | null = null;
  let busy = false;

  const lock = (locked: boolean) => {
    for (const field of form.elements) if (field !== submit) (field as HTMLInputElement).disabled = locked;
  };

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    error.textContent = "";
    const send = pending ?? options.prepare((message) => { error.textContent = message; });
    if (!send) return;

    busy = submit.disabled = true;
    submit.textContent = "Saving…";
    lock(true);
    try {
      await send();
      if (form.isConnected) { // otherwise it was dismissed, and a newer sheet may be open
        whenSheetCloses(() => {});
        closeSheet();
      }
      notify(options.saved);
      await loadAll({ afterSaving: true });
      return;
    } catch (problem) {
      if (problem instanceof SessionEnded) return;
      busy = submit.disabled = false;
      submit.textContent = label;
      if (isUncertain(problem)) {
        if (!form.isConnected) { // closed while saving
          notify("That may not have been saved. Check the list.", 5000);
          void loadAll();
          return;
        }
        pending = send;
        submit.textContent = "Try again";
        error.textContent = "We could not confirm that this was saved. Trying again will not duplicate it.";
        if (!form.querySelector(".cancel")) {
          form.append(h("button", { class: "secondary cancel", type: "button", onclick: closeSheet }, "Cancel"));
        }
        whenSheetCloses(() => void loadAll()); // shows what was really saved
        return;
      }
      pending = null;
      if (!form.isConnected) return notify("That was not saved.", 5000);
      lock(false);
      if (!(problem instanceof ApiError)) throw problem;
      if (options.refused?.(problem)) return;
      error.textContent = problem.message;
      if (problem.status === 409 || problem.status === 404) {
        // The record is not what this form believed. Never retry with a new ID.
        lock(true);
        submit.disabled = true;
        whenSheetCloses(() => void loadAll());
      }
    }
  });
}
