import { derivePasswordKey } from "../../../backend/src/password-key.ts";
import { api, ApiError, SessionEnded } from "../api.ts";
import { h, icon } from "../dom.ts";
import type { User } from "../types.ts";

export const logo = () => h("div", { class: "logo" }, h("i", {}), "DuoExpenses");

export function login(main: HTMLElement, signedIn: (user: User) => void) {
  const username = h("input", {
    name: "username", autocomplete: "username", required: true, maxlength: 64,
    autocapitalize: "none", autocorrect: "off", spellcheck: "false",
  });
  const password = h("input", { name: "password", type: "password", autocomplete: "current-password", required: true });
  const toggle = h("button", {
    class: "reveal", type: "button", "aria-label": "Show password", "aria-pressed": "false",
    onclick: () => reveal(password.type === "password"),
  }, icon("eye"));
  function reveal(visible: boolean) {
    password.type = visible ? "text" : "password";
    toggle.setAttribute("aria-pressed", String(visible));
    toggle.replaceChildren(icon(visible ? "eyeOff" : "eye"));
  }
  const error = h("small", { class: "danger error", role: "alert" });
  const submit = h("button", { class: "primary" }, "Sign in");
  // method="post" keeps the password out of the address even if a script failed.
  const form = h("form", { class: "card", method: "post" },
    h("label", {}, "Username", username),
    h("div", { class: "field" }, h("label", {}, "Password", password), toggle),
    error, submit);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    submit.textContent = "Signing in…";
    error.textContent = "";
    reveal(false); // password managers only offer to save hidden fields
    try {
      const name = username.value;
      const parameters = await api("POST", "/auth/login/start", { username: name });
      const user = await api<User>("POST", "/auth/login", {
        username: name, password_key: await derivePasswordKey(password.value, parameters),
      });
      form.reset(); // forget the password as soon as it has been used
      signedIn(user);
    } catch (problem) {
      if (problem instanceof SessionEnded) return;
      submit.disabled = false;
      submit.textContent = "Sign in";
      error.textContent = problem instanceof ApiError && problem.status >= 500
        ? "Sign in is not available right now. Try again." : (problem as Error).message;
      if (problem instanceof ApiError && problem.code === "LOGIN_FAILED") {
        password.value = "";
        password.focus();
      }
    }
  });
  main.replaceChildren(h("section", { class: "login" }, h("h1", {}, logo()), form));
}
