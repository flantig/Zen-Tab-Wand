// Zen Tab Wand - click-to-rename control for new groups in the preview modal.

import { ARIA_LABEL_ATTR, h } from "./config.mjs";

/**
 * A group name button that swaps itself for a text field. Enter, Tab or blur
 * call `onCommit(value)`; Escape restores the button and is swallowed so the
 * dialog stays open. `button.cancelRename()` returns true if a field was open.
 */
export const createRenameControl = (name, { focusKey, canStart, onCommit }) => {
  const button = h("button", { class: "pm-group-name pm-group-rename", text: name });
  button.type = "button";
  button.setAttribute(ARIA_LABEL_ATTR, `Rename new group ${name}`);
  button.setAttribute("data-pm-focus", focusKey);
  let input = null;

  const close = () => {
    const field = input;
    input = null;
    field.replaceWith(button);
  };
  button.cancelRename = () => {
    if (!input) return false;
    close();
    button.focus();
    return true;
  };
  const commit = (via) => {
    if (!input) return;
    const { value } = input;
    close();
    onCommit(value, via);
  };

  button.addEventListener("click", (e) => {
    e.stopPropagation();
    if (input || !canStart()) return;
    input = h("input", { class: "pm-group-rename-input" });
    input.type = "text";
    input.value = name;
    input.setAttribute(ARIA_LABEL_ATTR, `New group name for ${name}`);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        button.cancelRename();
      } else if (event.key === "Enter") {
        event.preventDefault();
        commit("enter");
      } else if (event.key === "Tab") {
        // Not prevented: focus moves on from the restored name button.
        commit("tab");
      }
    });
    input.addEventListener("blur", () => commit("blur"));
    button.replaceWith(input);
    input.focus();
    input.select?.();
  });
  return button;
};
