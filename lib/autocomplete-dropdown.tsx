"use client";

import { useMemo } from "react";
import { getSuggestions, type ItemFrequency } from "./autocomplete";

type AutocompleteDropdownProps = {
  inputValue: string;
  frequency: ItemFrequency;
  highlightedIndex: number;
  isOpen: boolean;
  onSelect: (suggestion: string) => void;
  onHighlight: (index: number) => void;
  /** Called when a touch or pen goes down on a suggestion, before any blur it may cause. */
  onTouchPressOnSuggestion?: () => void;
  /** Called when the browser cancels that touch (e.g. it became a scroll). */
  onTouchCancelOnSuggestion?: () => void;
};

export function AutocompleteDropdown({
  inputValue,
  frequency,
  highlightedIndex,
  isOpen,
  onSelect,
  onHighlight,
  onTouchPressOnSuggestion,
  onTouchCancelOnSuggestion,
}: AutocompleteDropdownProps) {
  const suggestions = useMemo(
    () => getSuggestions(inputValue, frequency),
    [inputValue, frequency]
  );

  // Don't show dropdown if closed or no suggestions
  if (!isOpen || suggestions.length === 0) {
    return null;
  }

  return (
    <div
      className="absolute left-0 right-0 top-full z-50 mt-1 max-h-[250px] overflow-y-auto rounded-xl border border-[var(--card-border)] bg-[var(--card-bg)] shadow-brand-lg"
      role="listbox"
      aria-label="Item suggestions"
      // Clicking the list's scrollbar shouldn't blur the input and close it
      onMouseDown={(e) => e.preventDefault()}
    >
      {suggestions.map((suggestion, index) => (
        <button
          key={suggestion}
          type="button"
          role="option"
          aria-selected={index === highlightedIndex}
          // Keep the input focused (and the on-screen keyboard up) through the
          // tap. Chrome honors this, but iOS Safari still moves focus off the
          // input when it synthesizes the click, so the page also has to
          // ignore that blur (see onTouchPressOnSuggestion). Mouse presses
          // keep focus via the mousedown handler below, so they skip that.
          onPointerDown={(e) => {
            e.preventDefault();
            if (e.pointerType !== "mouse") onTouchPressOnSuggestion?.();
          }}
          onPointerCancel={(e) => {
            if (e.pointerType !== "mouse") onTouchCancelOnSuggestion?.();
          }}
          // Some browsers still fire mousedown after a cancelled pointerdown.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onSelect(suggestion)}
          onMouseEnter={() => onHighlight(index)}
          className={`w-full px-5 py-3 text-left text-base transition-colors duration-75 first:rounded-t-xl last:rounded-b-xl ${
            index === highlightedIndex
              ? "bg-[var(--color-primary-lightest)] text-[var(--color-primary)]"
              : "text-[var(--foreground)] hover:bg-[var(--color-neutral-100)] dark:hover:bg-[var(--color-neutral-200)]"
          }`}
          style={{ minHeight: "44px" }} // Ensure touch targets are large enough
        >
          {suggestion}
        </button>
      ))}
    </div>
  );
}
