"use client";

import { useState, useRef, useMemo, useEffect, useCallback, useSyncExternalStore } from "react";
import { useLists } from "@/lib/useLists";
import { ListSwitcher } from "@/components/ListSwitcher";
import { ListModal } from "@/components/ListModal";
import { ArchivedListsModal } from "@/components/ArchivedListsModal";
import { ConfirmModal } from "@/components/ConfirmModal";
import { PasteListModal } from "@/components/PasteListModal";

// Custom hook to track online/offline status
function useOnlineStatus(): boolean {
  const subscribe = (callback: () => void) => {
    window.addEventListener("online", callback);
    window.addEventListener("offline", callback);
    return () => {
      window.removeEventListener("online", callback);
      window.removeEventListener("offline", callback);
    };
  };

  const getSnapshot = () => navigator.onLine;
  const getServerSnapshot = () => true; // Assume online during SSR

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

const PENDING_CATEGORIZATION_KEY = "grocery-list-pending-categorization";
import type { GroceryItem, PendingCategorization, PendingDeletion } from "@/lib/types";
import { FALLBACK_SECTION_KEY, SECTIONS, type SectionKey } from "@/lib/sections";
import {
  loadItemFrequency,
  saveItemFrequency,
  incrementItemFrequency,
  getSuggestions,
  aggregateItemFrequency,
  type ItemFrequency,
} from "@/lib/autocomplete";
import { AutocompleteDropdown } from "@/lib/autocomplete-dropdown";
import {
  MAX_PASTE_CHARS,
  MAX_PARSED_ITEMS,
  requestParsedList,
  buildItemsFromParsed,
  splitPastedText,
  isMultiLinePaste,
  ParseListError,
} from "@/lib/parse-list";

// How long a blur caused by tapping a suggestion waits for that tap's click
// before the dropdown closes anyway.
const SUGGESTION_TAP_BLUR_GRACE_MS = 300;

const PASTE_TOO_LONG_MESSAGE = `That list is too long (max ${MAX_PASTE_CHARS.toLocaleString("en-US")} characters)`;

function loadPendingCategorizations(): PendingCategorization[] {
  if (typeof window === "undefined") return [];
  const saved = localStorage.getItem(PENDING_CATEGORIZATION_KEY);
  if (saved) {
    try {
      return JSON.parse(saved) as PendingCategorization[];
    } catch {
      return [];
    }
  }
  return [];
}

function savePendingCategorizations(pending: PendingCategorization[]): void {
  if (typeof window === "undefined") return;
  if (pending.length === 0) {
    localStorage.removeItem(PENDING_CATEGORIZATION_KEY);
  } else {
    localStorage.setItem(PENDING_CATEGORIZATION_KEY, JSON.stringify(pending));
  }
}

// Register service worker for PWA offline support (production only)
function registerServiceWorker() {
  if (typeof window === "undefined") return;
  if (!("serviceWorker" in navigator)) return;
  if (process.env.NODE_ENV !== "production") return;

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then((registration) => {
        console.log("Service Worker registered with scope:", registration.scope);

        // Handle updates
        registration.onupdatefound = () => {
          const installingWorker = registration.installing;
          if (!installingWorker) return;

          installingWorker.onstatechange = () => {
            if (installingWorker.state === "installed") {
              if (navigator.serviceWorker.controller) {
                console.log("Service Worker updated and ready");
              } else {
                console.log("Service Worker installed for the first time");
              }
            }
          };
        };
      })
      .catch((error) => {
        console.error("Service Worker registration failed:", error);
      });
  });
}

// Initialize service worker registration
registerServiceWorker();

export default function Home() {
  // List management hook
  const { lists, activeListId, activeList, setActiveList, createList, updateList, updateListItems, deleteList, archiveList, restoreList, duplicateList } = useLists();
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [createModalKey, setCreateModalKey] = useState(0);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [editModalKey, setEditModalKey] = useState(0);
  const [isArchivedModalOpen, setIsArchivedModalOpen] = useState(false);
  const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false);
  const [isClearCheckedConfirmOpen, setIsClearCheckedConfirmOpen] = useState(false);

  const [items, setItems] = useState<GroceryItem[]>(() => activeList?.items ?? []);
  const [inputValue, setInputValue] = useState("");
  const [categorizingItems, setCategorizingItems] = useState<Set<string>>(new Set());
  const [removingItems, setRemovingItems] = useState<Set<string>>(new Set());
  const [newItems, setNewItems] = useState<Set<string>>(new Set());
  const [isInitialLoad, setIsInitialLoad] = useState(true);
  const [pendingCategorizations, setPendingCategorizations] = useState<PendingCategorization[]>(loadPendingCategorizations);
  const [isRetryingPending, setIsRetryingPending] = useState(false);
  const [itemFrequency, setItemFrequency] = useState<ItemFrequency>(() => {
    // Initialize from localStorage, will be updated from lists via useEffect
    return loadItemFrequency();
  });
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [pendingDeletions, setPendingDeletions] = useState<PendingDeletion[]>([]);
  const [duplicateWarning, setDuplicateWarning] = useState<string | null>(null);
  const [categorizationFailedMessage, setCategorizationFailedMessage] = useState<string | null>(null);
  const [sectionPickerItemId, setSectionPickerItemId] = useState<string | null>(null);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editQuantity, setEditQuantity] = useState<string>("");
  const [editUnit, setEditUnit] = useState<string>("");
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isPasteModalOpen, setIsPasteModalOpen] = useState(false);
  const [pasteModalKey, setPasteModalKey] = useState(0);
  const [isAddingList, setIsAddingList] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // True between a touch on a suggestion and its click. iOS Safari blurs the
  // input during that window even though pointerdown was cancelled; closing
  // the dropdown on that blur would unmount the suggestion before its click.
  const suggestionTapInProgressRef = useRef(false);
  // Closes the dropdown if a suggestion tap's blur isn't followed by a selection
  const suggestionBlurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearSuggestionBlurTimer = () => {
    if (suggestionBlurTimerRef.current !== null) {
      clearTimeout(suggestionBlurTimerRef.current);
      suggestionBlurTimerRef.current = null;
    }
  };
  const closeDropdown = () => {
    suggestionTapInProgressRef.current = false;
    setIsDropdownOpen(false);
    setHighlightedIndex(-1);
  };
  const isOnline = useOnlineStatus();

  // Sync items from the active list when switching lists
  useEffect(() => {
    setItems(activeList?.items ?? []);
  }, [activeListId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Persist item changes back to the active list's storage
  const activeListIdRef = useRef(activeListId);
  activeListIdRef.current = activeListId;
  // Latest items/frequency for async paste handling (avoids stale closures)
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const itemFrequencyRef = useRef(itemFrequency);
  itemFrequencyRef.current = itemFrequency;
  useEffect(() => {
    if (activeListIdRef.current) {
      updateListItems(activeListIdRef.current, items);
    }
  }, [items, updateListItems]);

  // Mark initial load complete after first render
  useEffect(() => {
    const timer = setTimeout(() => {
      setIsInitialLoad(false);
    }, 500); // Wait for staggered animations to complete
    return () => clearTimeout(timer);
  }, []);

  // Clear new item animation flag after animation completes
  useEffect(() => {
    if (newItems.size > 0) {
      const timer = setTimeout(() => {
        setNewItems(new Set());
      }, 150); // Match animation duration
      return () => clearTimeout(timer);
    }
  }, [newItems]);

  // Save pending categorizations to localStorage whenever they change
  useEffect(() => {
    savePendingCategorizations(pendingCategorizations);
  }, [pendingCategorizations]);

  // Aggregate item frequency from all lists (including archived)
  // This makes autocomplete suggestions list-aware
  useEffect(() => {
    const aggregated = aggregateItemFrequency(lists);
    setItemFrequency(aggregated);
  }, [lists]);

  // Handle click/tap outside to close dropdown. pointerup rather than
  // mousedown: mobile browsers skip mousedown for taps on non-interactive
  // areas, and a touch that turns into a scroll ends in pointercancel instead,
  // so swiping the page doesn't dismiss the suggestions.
  useEffect(() => {
    const handlePointerUpOutside = (event: PointerEvent) => {
      if (!event.isPrimary) return;
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        suggestionTapInProgressRef.current = false;
        setIsDropdownOpen(false);
        setHighlightedIndex(-1);
      }
    };

    document.addEventListener("pointerup", handlePointerUpOutside);
    return () => document.removeEventListener("pointerup", handlePointerUpOutside);
  }, []);

  // Drop a pending suggestion-tap blur check if the page unmounts
  useEffect(() => () => clearSuggestionBlurTimer(), []);

  // Auto-dismiss toast after 5 seconds (resets on new deletions)
  useEffect(() => {
    if (pendingDeletions.length === 0) return;

    const timer = setTimeout(() => {
      setPendingDeletions([]);
    }, 5000);

    return () => clearTimeout(timer);
  }, [pendingDeletions.length]);

  // Auto-dismiss duplicate warning after 3 seconds
  useEffect(() => {
    if (!duplicateWarning) return;
    const timer = setTimeout(() => {
      setDuplicateWarning(null);
    }, 3000);
    return () => clearTimeout(timer);
  }, [duplicateWarning]);

  // Auto-dismiss categorization failed message after 5 seconds
  useEffect(() => {
    if (!categorizationFailedMessage) return;
    const timer = setTimeout(() => {
      setCategorizationFailedMessage(null);
    }, 5000);
    return () => clearTimeout(timer);
  }, [categorizationFailedMessage]);

  // Retry pending categorizations when network comes back online
  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleOnline = () => {
      if (pendingCategorizations.length === 0) return;

      // Retry all pending categorizations within 5 seconds
      pendingCategorizations.forEach((pending, index) => {
        setTimeout(() => {
          categorizeItem(pending.itemId, pending.itemName);
        }, index * 100); // Stagger retries to avoid overwhelming the API
      });
    };

    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [pendingCategorizations]);

  const categorizeItem = async (itemId: string, itemName: string) => {
    // Mark item as being categorized
    setCategorizingItems((prev) => new Set(prev).add(itemId));

    try {
      const response = await fetch("/api/categorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ item: itemName }),
      });

      const data = await response.json();
      const section: SectionKey = data.section || FALLBACK_SECTION_KEY;

      if (data.error) {
        // API returned an error flag — categorization failed
        setItems((prev) =>
          prev.map((item) =>
            item.id === itemId ? { ...item, section, pendingCategorization: false, categorizationFailed: true } : item
          )
        );
        setCategorizationFailedMessage(`Couldn't auto-categorize "${itemName}" — tap the warning icon to pick a section`);
      } else {
        setItems((prev) =>
          prev.map((item) => {
            if (item.id === itemId) {
              return {
                ...item,
                section,
                quantity: item.quantity !== undefined ? item.quantity : data.quantity,
                unit: item.unit !== undefined ? item.unit : data.unit,
                name: item.name !== itemName ? item.name : (data.cleanName || item.name),
                originalName: itemName,
                pendingCategorization: false,
                categorizationFailed: false
              };
            }
            return item;
          })
        );
      }

      // Remove from pending categorizations on success
      setPendingCategorizations((prev) =>
        prev.filter((p) => p.itemId !== itemId)
      );
    } catch (error) {
      // Check if this is a network error (offline)
      if (!navigator.onLine || error instanceof TypeError) {
        // Mark item as pending categorization
        setItems((prev) =>
          prev.map((item) =>
            item.id === itemId ? { ...item, pendingCategorization: true } : item
          )
        );

        // Add to pending categorizations if not already there
        setPendingCategorizations((prev) => {
          if (prev.some((p) => p.itemId === itemId)) return prev;
          return [...prev, { itemId, itemName }];
        });
      } else {
        // Non-network error — mark as failed categorization
        setItems((prev) =>
          prev.map((item) =>
            item.id === itemId ? { ...item, categorizationFailed: true } : item
          )
        );
        setCategorizationFailedMessage(`Couldn't auto-categorize "${itemName}" — tap the warning icon to pick a section`);
      }
    } finally {
      // Remove from categorizing set
      setCategorizingItems((prev) => {
        const next = new Set(prev);
        next.delete(itemId);
        return next;
      });
    }
  };

  const retryPendingCategorizations = async () => {
    if (pendingCategorizations.length === 0) return;

    setIsRetryingPending(true);

    // Stagger categorizations to avoid overwhelming the API
    for (let i = 0; i < pendingCategorizations.length; i++) {
      const pending = pendingCategorizations[i];
      await new Promise((resolve) => setTimeout(resolve, i * 100));
      await categorizeItem(pending.itemId, pending.itemName);
    }

    setIsRetryingPending(false);
  };

  const assignSection = (itemId: string, section: SectionKey) => {
    setItems((prev) =>
      prev.map((item) =>
        item.id === itemId ? { ...item, section, categorizationFailed: false } : item
      )
    );
    setSectionPickerItemId(null);
  };

  const startEditingItem = (item: GroceryItem) => {
    setEditingItemId(item.id);
    setEditQuantity(item.quantity || "");
    setEditUnit(item.unit || "");
  };

  const saveItemEdits = (itemId: string) => {
    setItems((prev) =>
      prev.map((item) =>
        item.id === itemId
          ? {
              ...item,
              quantity: editQuantity.trim() || undefined,
              unit: editUnit.trim() || undefined,
            }
          : item
      )
    );
    setEditingItemId(null);
  };

  const cancelEditingItem = () => {
    setEditingItemId(null);
  };

  const addItem = (suggestion?: string) => {
    const trimmedValue = (suggestion ?? inputValue).trim();
    if (!trimmedValue) return;

    // Check for duplicate among unchecked items
    const normalizedName = trimmedValue.toLowerCase();
    const duplicate = items.find(
      (item) => !item.checked && item.name.trim().toLowerCase() === normalizedName
    );
    if (duplicate) {
      setDuplicateWarning(`'${duplicate.name}' is already on your list`);
      // The open dropdown would cover the warning below the input
      closeDropdown();
      return;
    }

    const newItem: GroceryItem = {
      id: crypto.randomUUID(),
      name: trimmedValue,
      section: FALLBACK_SECTION_KEY,
      checked: false,
    };

    setItems((prev) => [...prev, newItem]);
    setNewItems((prev) => new Set(prev).add(newItem.id));
    setInputValue("");

    // Update item frequency
    const newFrequency = incrementItemFrequency(trimmedValue, itemFrequency);
    setItemFrequency(newFrequency);
    saveItemFrequency(newFrequency);

    // Reset highlighted index and close dropdown
    setHighlightedIndex(-1);
    setIsDropdownOpen(false);

    inputRef.current?.focus();

    // Categorize the item asynchronously
    categorizeItem(newItem.id, trimmedValue);
  };

  // Append a batch of new items in one update, animate them, bump frequency, and summarize.
  // `overflow` counts items past MAX_PARSED_ITEMS that weren't added.
  const appendItemBatch = (added: GroceryItem[], skipped: string[], overflow: number) => {
    const overflowNote =
      overflow > 0 ? ` · ${overflow} more didn't fit (${MAX_PARSED_ITEMS} max per paste) — paste them separately` : "";

    if (added.length === 0) {
      setToastMessage(
        (skipped.length > 0 ? "All of those are already on your list" : "Couldn't find any items in that text") +
          overflowNote
      );
      return;
    }

    setItems((prev) => [...prev, ...added]);
    setNewItems((prev) => {
      const next = new Set(prev);
      added.forEach((item) => next.add(item.id));
      return next;
    });

    const newFrequency = added.reduce(
      (frequency, item) => incrementItemFrequency(item.name, frequency),
      itemFrequencyRef.current
    );
    saveItemFrequency(newFrequency);
    setItemFrequency(newFrequency);

    const skippedNote = skipped.length > 0 ? ` · skipped ${skipped.length} already on your list` : "";
    setToastMessage(`Added ${added.length} item${added.length !== 1 ? "s" : ""}${skippedNote}${overflowNote}`);
  };

  // Fallback when the list parser is unavailable: add each line, then categorize one by one
  const addLinesIndividually = (lines: string[]) => {
    const { added, skipped } = buildItemsFromParsed(
      lines.slice(0, MAX_PARSED_ITEMS).map((name) => ({ name, section: FALLBACK_SECTION_KEY })),
      itemsRef.current
    );
    appendItemBatch(added, skipped, Math.max(0, lines.length - MAX_PARSED_ITEMS));

    // Stagger categorizations to avoid overwhelming the API
    added.forEach((item, index) => {
      setTimeout(() => categorizeItem(item.id, item.name), index * 100);
    });
  };

  const addPastedList = async (text: string) => {
    if (isAddingList || !text.trim()) return;
    if (text.length > MAX_PASTE_CHARS) {
      setToastMessage(PASTE_TOO_LONG_MESSAGE);
      return;
    }

    // If the user switches lists mid-request, don't write the items into the new list
    const listIdAtStart = activeListIdRef.current;
    const switchedLists = () => {
      if (activeListIdRef.current === listIdAtStart) return false;
      setToastMessage("Switched lists — pasted items weren't added");
      return true;
    };

    setIsAddingList(true);
    closeDropdown();
    try {
      const { items: parsed, overflow } = await requestParsedList(text);
      if (switchedLists()) return;
      const { added, skipped } = buildItemsFromParsed(parsed, itemsRef.current);
      appendItemBatch(added, skipped, overflow);
    } catch (error) {
      if (error instanceof ParseListError && error.kind === "too-long") {
        setToastMessage(PASTE_TOO_LONG_MESSAGE);
        return;
      }
      // Network/API failure — fall back to adding lines individually
      if (switchedLists()) return;
      addLinesIndividually(splitPastedText(text));
    } finally {
      setIsAddingList(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const suggestions = getSuggestions(inputValue, itemFrequency);

    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (suggestions.length === 0) return;
      if (!isDropdownOpen) {
        // Reopen (e.g. after Escape) with the first suggestion highlighted
        setIsDropdownOpen(true);
        setHighlightedIndex(0);
      } else if (highlightedIndex < 0) {
        setHighlightedIndex(0);
      } else if (highlightedIndex < suggestions.length - 1) {
        setHighlightedIndex(highlightedIndex + 1);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (suggestions.length === 0 || !isDropdownOpen) return;
      if (highlightedIndex > 0) {
        setHighlightedIndex(highlightedIndex - 1);
      } else if (highlightedIndex === 0) {
        setHighlightedIndex(-1);
      }
    } else if (e.key === "Enter") {
      // Only pick a suggestion the user can see highlighted
      if (isDropdownOpen && highlightedIndex >= 0 && highlightedIndex < suggestions.length) {
        addItem(suggestions[highlightedIndex]);
      } else {
        addItem();
      }
    } else if (e.key === "Escape") {
      setHighlightedIndex(-1);
      setIsDropdownOpen(false);
    }
  };

  const handleSuggestionSelect = (suggestion: string) => {
    suggestionTapInProgressRef.current = false;
    clearSuggestionBlurTimer();
    if (isAddingList) return;
    // iOS may have blurred the input during the tap; bring focus (and the
    // keyboard) back even if addItem bails out on a duplicate.
    inputRef.current?.focus();
    addItem(suggestion);
  };

  const handleHighlightChange = (index: number) => {
    setHighlightedIndex(index);
  };

  const toggleChecked = (itemId: string) => {
    setItems((prev) =>
      prev.map((item) =>
        item.id === itemId ? { ...item, checked: !item.checked } : item
      )
    );
  };

  const removeItem = useCallback((itemId: string) => {
    // Start the fade-out animation
    setRemovingItems((prev) => new Set(prev).add(itemId));

    // Wait for animation to complete (150ms) before actually removing
    setTimeout(() => {
      // Capture item info before removing, then update both states separately.
      // setPendingDeletions must NOT be inside the setItems updater — React strict
      // mode calls updaters twice, which would create duplicate pending deletions.
      setItems((prevItems) => {
        const itemIndex = prevItems.findIndex((item) => item.id === itemId);
        const item = prevItems[itemIndex];

        if (item) {
          setPendingDeletions((prev) => {
            // Guard against duplicates from strict mode double-invocation
            if (prev.some((d) => d.item.id === itemId)) return prev;
            return [...prev, { item, originalIndex: itemIndex }];
          });
        }

        return prevItems.filter((i) => i.id !== itemId);
      });

      // Clear the removing state
      setRemovingItems((prev) => {
        const next = new Set(prev);
        next.delete(itemId);
        return next;
      });
    }, 150); // Match the CSS animation duration
  }, []);

  const undoDeletion = useCallback(() => {
    if (pendingDeletions.length === 0) return;

    // Get the most recently deleted item (last in array)
    const mostRecent = pendingDeletions[pendingDeletions.length - 1];
    const { item, originalIndex } = mostRecent;

    // Restore item to its original position
    setItems((prev) => {
      const newItems = [...prev];
      // Clamp index to valid range
      const insertIndex = Math.min(originalIndex, newItems.length);
      newItems.splice(insertIndex, 0, item);
      return newItems;
    });

    // Trigger fade-in animation for the restored item
    setNewItems((prev) => new Set(prev).add(item.id));

    // Remove only the undone item from pending deletions
    setPendingDeletions((prev) => prev.slice(0, -1));
  }, [pendingDeletions]);

  const clearList = () => {
    setIsClearConfirmOpen(true);
  };

  const confirmClearList = () => {
    setItems([]);
    setIsClearConfirmOpen(false);
  };

  const clearCheckedItems = () => {
    setIsClearCheckedConfirmOpen(true);
  };

  const confirmClearCheckedItems = () => {
    const checkedIds = items.filter((item) => item.checked).map((item) => item.id);
    // Start the fade-out animation for all checked items
    setRemovingItems((prev) => {
      const next = new Set(prev);
      for (const id of checkedIds) next.add(id);
      return next;
    });

    // Wait for animation to complete before removing from state
    setTimeout(() => {
      setItems((prev) => prev.filter((item) => !item.checked));
      setRemovingItems((prev) => {
        const next = new Set(prev);
        for (const id of checkedIds) next.delete(id);
        return next;
      });
    }, 150);

    setIsClearCheckedConfirmOpen(false);
  };

  // Auto-dismiss toast after 3 seconds
  useEffect(() => {
    if (!toastMessage) return;
    // Give longer messages (e.g. paste overflow notes) time to be read
    const timer = setTimeout(() => {
      setToastMessage(null);
    }, toastMessage.length > 60 ? 6000 : 3000);
    return () => clearTimeout(timer);
  }, [toastMessage]);

  const formatListForSharing = useCallback(() => {
    if (!activeList) return "";
    let text = `Grocery List: ${activeList.name}\n\n`;

    const unchecked = items.filter(i => !i.checked);
    const checked = items.filter(i => i.checked);

    if (unchecked.length > 0) {
      text += "To Buy:\n";
      unchecked.forEach(item => text += `- [ ] ${item.name}\n`);
      text += "\n";
    }

    if (checked.length > 0) {
      text += "Got It:\n";
      checked.forEach(item => text += `- [x] ${item.name}\n`);
    }

    return text.trim();
  }, [activeList, items]);

  const handleShareList = useCallback(async () => {
    const text = formatListForSharing();
    const shareData = {
      title: activeList?.name || 'Grocery List',
      text: text,
    };

    try {
      if (navigator.share && navigator.canShare && navigator.canShare(shareData)) {
        await navigator.share(shareData);
      } else {
        let copied = false;
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch (err) {
          console.warn("Clipboard API failed, using fallback:", err);
          const textArea = document.createElement("textarea");
          textArea.value = text;
          textArea.style.position = "fixed";
          textArea.style.opacity = "0";
          document.body.appendChild(textArea);
          textArea.focus();
          textArea.select();
          try {
            document.execCommand('copy');
            copied = true;
          } catch (e) {
            console.error("Fallback clipboard copy failed:", e);
          } finally {
            document.body.removeChild(textArea);
          }
        }
        
        if (copied) {
          setToastMessage("List copied to clipboard!");
        } else {
          setToastMessage("Failed to copy list");
        }
      }
    } catch (error) {
      console.error("Error sharing list:", error);
    }
  }, [formatListForSharing, activeList]);

  // Group items by section, maintaining the order defined in SECTIONS
  // and the order items were added within each section
  const groupedItems = useMemo(() => {
    const groups = new Map<SectionKey, GroceryItem[]>();

    // Initialize groups for all sections that have items
    for (const item of items) {
      const sectionItems = groups.get(item.section) || [];
      sectionItems.push(item);
      groups.set(item.section, sectionItems);
    }

    // Return sections in the predefined order, only those with items
    return SECTIONS
      .filter((section) => groups.has(section.key))
      .map((section) => ({
        section,
        items: groups.get(section.key) || [],
      }));
  }, [items]);

  return (
    <div className="min-h-screen bg-[var(--background)]">
      <main className="mx-auto max-w-3xl px-4 py-8">
        {/* Header with brand identity */}
        <header className="mb-10 text-center">
          <div className="mb-4 flex items-center justify-center gap-3">
            {/* Brand icon - abstract geometric shape */}
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-[var(--color-primary)] to-[var(--color-accent)] shadow-brand-md">
              <svg
                width="20"
                height="20"
                viewBox="0 0 20 20"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                className="text-white"
              >
                <rect x="2" y="2" width="6" height="6" rx="1" fill="currentColor" opacity="0.9" />
                <rect x="12" y="2" width="6" height="6" rx="1" fill="currentColor" opacity="0.7" />
                <rect x="2" y="12" width="6" height="6" rx="1" fill="currentColor" opacity="0.7" />
                <rect x="12" y="12" width="6" height="6" rx="1" fill="currentColor" opacity="0.9" />
              </svg>
            </div>
            <h1 className="text-3xl font-bold tracking-tight text-[var(--foreground)]">
              Grocery AI
            </h1>
          </div>
          <p className="text-base text-[var(--color-neutral-500)]">
            Smart shopping lists
          </p>
          {/* Gradient accent line */}
          <div className="mx-auto mt-6 h-px w-24 bg-gradient-to-r from-transparent via-[var(--color-primary)] to-transparent opacity-40" />

          {/* List switcher dropdown */}
          <div className="mt-4 flex justify-center">
            <ListSwitcher
              lists={lists}
              activeListId={activeListId}
              activeList={activeList}
              setActiveList={setActiveList}
              onCreateNewList={() => {
                setCreateModalKey((k) => k + 1);
                setIsCreateModalOpen(true);
              }}
              onEditList={() => {
                setEditModalKey((k) => k + 1);
                setIsEditModalOpen(true);
              }}
              onArchiveList={() => {
                if (activeListId) {
                  archiveList(activeListId);
                }
              }}
              onDuplicateList={() => {
                if (activeListId) {
                  duplicateList(activeListId);
                }
              }}
              onShareList={handleShareList}
              onViewArchived={() => {
                setIsArchivedModalOpen(true);
              }}
            />
          </div>
        </header>

        {/* Offline status indicator */}
        {!isOnline && (
          <div className="mb-6 flex items-center justify-center gap-2 rounded-xl border border-[var(--color-neutral-300)] bg-[var(--color-neutral-100)] px-4 py-3 text-sm text-[var(--color-neutral-600)] shadow-brand-sm dark:border-[var(--color-neutral-600)] dark:bg-[var(--color-neutral-200)] dark:text-[var(--color-neutral-700)]">
            <svg className="h-4 w-4 flex-shrink-0" viewBox="0 0 24 24" fill="none">
              <path d="M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              <path d="M12 6V12L16 14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
            <span>You&apos;re offline — categorization will resume when connected</span>
          </div>
        )}

        {/* Pending categorizations refresh button */}
        {pendingCategorizations.length > 0 && (
          <button
            onClick={retryPendingCategorizations}
            disabled={isRetryingPending}
            className="mb-6 flex w-full items-center justify-center gap-2 rounded-xl border border-[var(--color-primary)] bg-[var(--color-primary-lighter)] px-4 py-3 text-sm font-medium text-[var(--color-primary)] shadow-brand-sm transition-all duration-150 ease-out hover:bg-[var(--color-primary-lightest)] disabled:opacity-70 dark:hover:bg-[var(--color-primary-lightest)]"
          >
            {isRetryingPending ? (
              <>
                <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                </svg>
                <span>Categorizing {pendingCategorizations.length} item{pendingCategorizations.length !== 1 ? "s" : ""}...</span>
              </>
            ) : (
              <>
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M23 4v6h-6M1 20v-6h6" />
                  <path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15" />
                </svg>
                <span>Retry {pendingCategorizations.length} item{pendingCategorizations.length !== 1 ? "s" : ""}</span>
              </>
            )}
          </button>
        )}

        {/* Item input area */}
        <div className="mb-8">
          <div className="flex gap-3">
            <div
              ref={containerRef}
              className="relative flex-1"
              onBlur={(e) => {
                // Runs for the input and for suggestions (blur bubbles in React).
                // Keep open while focus stays inside, e.g. input -> suggestion via Tab.
                if (containerRef.current?.contains(e.relatedTarget as Node)) return;

                // A suggestion tap is in progress (iOS Safari blurs the input here,
                // before the click). Leave the dropdown mounted so the click can
                // land; if no selection refocuses the input shortly, treat it as a
                // real blur.
                if (suggestionTapInProgressRef.current) {
                  suggestionTapInProgressRef.current = false;
                  clearSuggestionBlurTimer();
                  suggestionBlurTimerRef.current = setTimeout(() => {
                    suggestionBlurTimerRef.current = null;
                    if (!containerRef.current?.contains(document.activeElement)) closeDropdown();
                  }, SUGGESTION_TAP_BLUR_GRACE_MS);
                  return;
                }

                // Focus left the autocomplete (e.g., tabbing away)
                closeDropdown();
              }}
            >
              <input
                ref={inputRef}
                type="text"
                value={inputValue}
                onChange={(e) => {
                  setInputValue(e.target.value);
                  setHighlightedIndex(-1); // Reset highlight when input changes
                  setIsDropdownOpen(true); // Open dropdown when typing
                  setDuplicateWarning(null); // Clear duplicate warning on input change
                }}
                onFocus={() => {
                  clearSuggestionBlurTimer();
                  // Reopen dropdown on focus if input has matching content
                  if (inputValue.length >= 2) {
                    setIsDropdownOpen(true);
                  }
                }}
                onClick={() => {
                  // Tapping outside can close the dropdown without blurring the
                  // input (mobile), so a tap on the still-focused input reopens it
                  if (inputValue.length >= 2) {
                    setIsDropdownOpen(true);
                  }
                }}
                onKeyDown={handleKeyDown}
                onPaste={(e) => {
                  // Multi-line pastes are parsed into separate items in one request
                  const text = e.clipboardData.getData("text");
                  if (isMultiLinePaste(text)) {
                    e.preventDefault();
                    setInputValue("");
                    setIsDropdownOpen(false);
                    void addPastedList(text);
                  }
                }}
                disabled={isAddingList}
                placeholder="Add an item (e.g., milk, bread...)"
                className="w-full rounded-xl border border-[var(--color-neutral-300)] bg-[var(--input-bg)] px-5 py-3.5 text-base text-[var(--foreground)] placeholder-[var(--color-neutral-400)] shadow-brand-md transition-all duration-150 ease-out focus:border-[var(--color-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]/30 dark:border-[var(--color-neutral-400)] dark:placeholder-[var(--color-neutral-500)] disabled:cursor-not-allowed disabled:opacity-70"
                autoFocus
              />
              <AutocompleteDropdown
                inputValue={inputValue}
                frequency={itemFrequency}
                highlightedIndex={highlightedIndex}
                isOpen={isDropdownOpen && !isAddingList}
                onSelect={handleSuggestionSelect}
                onHighlight={handleHighlightChange}
                onTouchPressOnSuggestion={() => {
                  clearSuggestionBlurTimer();
                  suggestionTapInProgressRef.current = true;
                }}
                onTouchCancelOnSuggestion={() => {
                  suggestionTapInProgressRef.current = false;
                }}
              />
            </div>
            <button
              onClick={() => addItem()}
              disabled={isAddingList}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--color-primary)] px-6 py-3.5 text-base font-semibold text-white shadow-brand-md transition-all duration-150 ease-out hover:bg-[var(--color-primary-hover)] hover:shadow-brand-lg active:scale-[0.98] active:bg-[var(--color-primary-active)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]/50 focus:ring-offset-2 focus:ring-offset-[var(--background)] disabled:cursor-not-allowed disabled:opacity-70"
            >
              {isAddingList ? (
                <>
                  <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                  </svg>
                  <span>Adding…</span>
                </>
              ) : (
                "Add"
              )}
            </button>
          </div>
          {/* Keyboard shortcut hint + paste a list */}
          <div className="mt-2.5 flex items-center justify-center gap-2 text-sm text-[var(--color-neutral-400)]">
            <p>
              Press <span className="font-medium text-[var(--color-neutral-500)]">⏎</span> to add
            </p>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => {
                setPasteModalKey((k) => k + 1);
                setIsPasteModalOpen(true);
              }}
              disabled={isAddingList}
              className="inline-flex items-center gap-1 font-medium text-[var(--color-primary)] transition-colors duration-150 ease-out hover:text-[var(--color-primary-hover)] hover:underline focus:outline-none focus-visible:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M16 4h2a2 2 0 012 2v14a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2h2" />
                <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
              </svg>
              Paste a list
            </button>
          </div>
          {/* Duplicate item warning */}
          {duplicateWarning && (
            <p className="mt-2 text-center text-sm text-[var(--color-error)]">
              {duplicateWarning}
            </p>
          )}
          {/* Categorization failed message */}
          {categorizationFailedMessage && (
            <p className="mt-2 text-center text-sm text-[var(--color-warning, #d97706)]">
              {categorizationFailedMessage}
            </p>
          )}
        </div>

        {items.length > 0 && (
          <div className="mb-6 flex gap-3">
            <button
              onClick={clearList}
              className="rounded-lg border border-[var(--color-neutral-300)] bg-[var(--card-bg)] px-4 py-2 text-sm font-medium text-[var(--color-neutral-600)] shadow-brand-sm transition-all duration-150 ease-out hover:bg-[var(--color-neutral-100)] hover:text-[var(--color-neutral-700)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]/30 focus:ring-offset-2 focus:ring-offset-[var(--background)] dark:border-[var(--color-neutral-600)] dark:hover:bg-[var(--color-neutral-200)] dark:hover:text-[var(--color-neutral-800)]"
            >
              Clear List
            </button>
            {items.some((item) => item.checked) && (
              <button
                onClick={clearCheckedItems}
                className="rounded-lg border border-[var(--color-neutral-300)] bg-[var(--card-bg)] px-4 py-2 text-sm font-medium text-[var(--color-neutral-600)] shadow-brand-sm transition-all duration-150 ease-out hover:bg-[var(--color-neutral-100)] hover:text-[var(--color-neutral-700)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]/30 focus:ring-offset-2 focus:ring-offset-[var(--background)] dark:border-[var(--color-neutral-600)] dark:hover:bg-[var(--color-neutral-200)] dark:hover:text-[var(--color-neutral-800)]"
              >
                Clear Checked
              </button>
            )}
          </div>
        )}

        {/* Empty state */}
        {items.length === 0 && (
          <div className="flex flex-col items-center justify-center py-16 text-center">
            {/* Empty state illustration/icon */}
            <div className="mb-6 flex h-20 w-20 items-center justify-center rounded-2xl bg-[var(--color-primary-lighter)] shadow-brand-md">
              <svg
                width="40"
                height="40"
                viewBox="0 0 40 40"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                className="text-[var(--color-primary)]"
              >
                {/* Shopping basket icon */}
                <path
                  d="M8 15C8 13.8954 8.89543 13 10 13H30C31.1046 13 32 13.8954 32 15V17C32 18.1046 31.1046 19 30 19H10C8.89543 19 8 18.1046 8 17V15Z"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M10 19V30C10 31.1046 10.8954 32 12 32H28C29.1046 32 30 31.1046 30 30V19"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M15 13V10C15 8.89543 15.8954 8 17 8H23C24.1046 8 25 8.89543 25 10V13"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M16 24V27"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
                <path
                  d="M20 24V27"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
                <path
                  d="M24 24V27"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
            </div>
            {/* Empty state message */}
            <p className="mb-2 text-lg font-medium text-[var(--foreground)]">
              Your list is empty
            </p>
            <p className="text-sm text-[var(--color-neutral-500)]">
              Add your first item to get started!
            </p>
          </div>
        )}

        <div className="space-y-5">
          {groupedItems.map(({ section, items }, index) => (
            <div
              key={section.key}
              className={`rounded-2xl border border-[var(--card-border)] bg-[var(--card-bg)] p-5 shadow-brand-md transition-all duration-150 ease-out ${isInitialLoad ? `animate-slide-up stagger-${Math.min(index + 1, 8)}` : ""}`}
            >
              {/* Section header with brand color accent */}
              <div className="mb-4 flex items-center gap-3">
                <div className="h-1.5 w-1.5 rounded-full bg-[var(--color-primary)]" />
                <h2 className="text-base font-semibold uppercase tracking-wide text-[var(--color-primary)]">
                  {section.displayName}
                </h2>
              </div>
              {/* Items list */}
              <div className="space-y-1.5">
                {items.map((item) => {
                  const isCategorizing = categorizingItems.has(item.id);
                  const isRemoving = removingItems.has(item.id);
                  const isNew = newItems.has(item.id);
                  return (
                  <div
                    key={item.id}
                    className={`flex items-center gap-4 rounded-xl px-4 py-3 transition-all duration-150 ease-out hover:bg-[var(--color-primary-lightest)] dark:hover:bg-[var(--color-primary-lightest)] ${isCategorizing ? "animate-shimmer bg-gradient-to-r from-[var(--color-primary-lightest)] via-[var(--color-primary-lighter)] to-[var(--color-primary-lightest)] bg-[length:200%_100%]" : ""} ${isNew ? "animate-fade-in" : ""} ${isRemoving ? "animate-fade-out" : ""}`}
                  >
                    {/* Custom styled checkbox */}
                    <button
                      onClick={() => toggleChecked(item.id)}
                      className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-md border-2 transition-all duration-150 ease-out focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]/30 ${
                        item.checked
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)]"
                          : "border-[var(--color-neutral-300)] bg-transparent hover:border-[var(--color-primary)] dark:border-[var(--color-neutral-500)]"
                      }`}
                      aria-label={item.checked ? "Mark as not purchased" : "Mark as purchased"}
                    >
                      {/* Checkmark icon */}
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 12 12"
                        fill="none"
                        xmlns="http://www.w3.org/2000/svg"
                        className={`text-white transition-all duration-200 ease-out ${
                          item.checked ? "scale-100 opacity-100" : "scale-50 opacity-0"
                        }`}
                      >
                        <path
                          d="M2.5 6L5 8.5L9.5 4"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                    {/* Item name with animated strikethrough */}
                    <span
                      className={`relative flex-1 text-[var(--foreground)] transition-all duration-200 ${
                        item.checked ? "text-[var(--color-neutral-400)]" : ""
                      }`}
                    >
                      {editingItemId === item.id ? (
                        <div className="flex flex-wrap items-center gap-2 pr-4 sm:flex-nowrap">
                          <input
                            type="text"
                            value={editQuantity}
                            onChange={(e) => setEditQuantity(e.target.value)}
                            placeholder="Qty (e.g. 2)"
                            className="w-20 rounded-md border border-[var(--color-neutral-300)] bg-[var(--input-bg)] px-2 py-1 text-sm text-[var(--foreground)] focus:border-[var(--color-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-primary)] dark:border-[var(--color-neutral-500)]"
                            autoFocus
                            onKeyDown={(e) => {
                              if (e.key === "Enter") saveItemEdits(item.id);
                              if (e.key === "Escape") cancelEditingItem();
                            }}
                          />
                          <input
                            type="text"
                            list="unit-options"
                            value={editUnit}
                            onChange={(e) => setEditUnit(e.target.value)}
                            placeholder="Unit (e.g. lbs)"
                            className="w-24 rounded-md border border-[var(--color-neutral-300)] bg-[var(--input-bg)] px-2 py-1 text-sm text-[var(--foreground)] focus:border-[var(--color-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-primary)] dark:border-[var(--color-neutral-500)]"
                            onKeyDown={(e) => {
                              if (e.key === "Enter") saveItemEdits(item.id);
                              if (e.key === "Escape") cancelEditingItem();
                            }}
                          />
                          <datalist id="unit-options">
                            <option value="oz" />
                            <option value="lbs" />
                            <option value="g" />
                            <option value="kg" />
                            <option value="gal" />
                            <option value="L" />
                            <option value="cups" />
                            <option value="tbsp" />
                            <option value="tsp" />
                            <option value="pcs" />
                            <option value="boxes" />
                            <option value="bags" />
                            <option value="cans" />
                            <option value="jars" />
                            <option value="bottles" />
                          </datalist>
                          <div className="flex items-center gap-1">
                            <button
                              onClick={() => saveItemEdits(item.id)}
                              className="rounded-md p-1 text-[var(--color-primary)] hover:bg-[var(--color-primary-lighter)] dark:hover:bg-[var(--color-primary)]/20"
                              aria-label="Save"
                            >
                              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M20 6L9 17l-5-5" />
                              </svg>
                            </button>
                            <button
                              onClick={cancelEditingItem}
                              className="rounded-md p-1 text-[var(--color-neutral-500)] hover:bg-[var(--color-neutral-200)] dark:hover:bg-[var(--color-neutral-700)]"
                              aria-label="Cancel"
                            >
                              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M18 6L6 18M6 6l12 12" />
                              </svg>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="flex w-full items-center text-left group cursor-pointer focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]/30 rounded-sm"
                          onClick={() => startEditingItem(item)}
                        >
                          {(item.quantity || item.unit) && (
                            <span className="mr-2 inline-flex items-center gap-1 rounded-md bg-[var(--color-primary-lighter)] px-2 py-0.5 text-sm font-medium text-[var(--color-primary)] group-hover:bg-[var(--color-primary-light)] transition-colors dark:bg-[var(--color-primary)]/20 dark:group-hover:bg-[var(--color-primary)]/30">
                              {item.quantity && <span>{item.quantity}</span>}
                              {item.unit && <span>{item.unit}</span>}
                            </span>
                          )}
                          <span className="group-hover:text-[var(--color-primary)] transition-colors">
                            {item.name}
                          </span>
                        </button>
                      )}
                      {/* Animated strikethrough line */}
                      <span
                        className={`pointer-events-none absolute left-0 top-1/2 h-px bg-[var(--color-neutral-400)] transition-all duration-200 ease-out ${
                          item.checked && editingItemId !== item.id ? "w-full" : "w-0"
                        }`}
                      />
                    </span>
                    {/* Categorizing indicator */}
                    {isCategorizing && (
                      <div className="flex items-center gap-1.5 text-xs text-[var(--color-primary)]">
                        <svg className="h-3.5 w-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                        </svg>
                        <span>sorting...</span>
                      </div>
                    )}
                    {/* Pending categorization indicator (waiting for connection) */}
                    {item.pendingCategorization && !isCategorizing && (
                      <div className="flex items-center gap-1.5 text-xs text-[var(--color-neutral-500)]">
                        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none">
                          <path d="M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                          <path d="M12 6V12L16 14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                        </svg>
                        <span>waiting for connection</span>
                      </div>
                    )}
                    {/* Failed categorization indicator */}
                    {item.categorizationFailed && !isCategorizing && (
                      <div className="relative">
                        <button
                          onClick={() => setSectionPickerItemId(sectionPickerItemId === item.id ? null : item.id)}
                          className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-[var(--color-warning, #d97706)] transition-all duration-150 ease-out hover:bg-[var(--color-warning, #d97706)]/10"
                          aria-label="Categorization failed — click to pick a section"
                          title="Categorization failed — click to pick a section"
                        >
                          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none">
                            <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                            <line x1="12" y1="9" x2="12" y2="13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                            <line x1="12" y1="17" x2="12.01" y2="17" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                          </svg>
                        </button>
                        {/* Section picker dropdown */}
                        {sectionPickerItemId === item.id && (
                          <div className="absolute right-0 top-full z-50 mt-1 max-h-64 w-48 overflow-y-auto rounded-xl border border-[var(--card-border)] bg-[var(--card-bg)] py-1 shadow-brand-lg">
                            {SECTIONS.map((s) => (
                              <button
                                key={s.key}
                                onClick={() => assignSection(item.id, s.key)}
                                className={`w-full px-3 py-2 text-left text-sm transition-colors duration-100 hover:bg-[var(--color-primary-lightest)] ${item.section === s.key ? "font-medium text-[var(--color-primary)]" : "text-[var(--foreground)]"}`}
                              >
                                {s.displayName}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    {/* Remove button - always visible for mobile accessibility */}
                    <button
                      onClick={() => removeItem(item.id)}
                      className="flex-shrink-0 rounded-lg p-3.5 text-[var(--color-neutral-400)] transition-all duration-150 ease-out hover:bg-[var(--color-error)]/10 hover:text-[var(--color-error)] focus:outline-none focus:ring-2 focus:ring-[var(--color-error)]/30"
                      aria-label={`Remove ${item.name}`}
                    >
                      <svg width="18" height="18" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      </svg>
                    </button>
                  </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </main>

      {/* Share toast */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-24 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-xl border border-[var(--color-neutral-300)] bg-[var(--card-bg)] px-4 py-3 shadow-brand-lg animate-slide-up dark:border-[var(--color-neutral-600)]"
        >
          <svg className="h-5 w-5 shrink-0 text-[var(--color-primary)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 6L9 17l-5-5" />
          </svg>
          <span className="text-sm font-medium text-[var(--foreground)]">
            {toastMessage}
          </span>
        </div>
      )}

      {/* Undo toast */}
      {pendingDeletions.length > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-6 left-1/2 z-50 flex -translate-x-1/2 items-center gap-4 rounded-xl border border-[var(--color-neutral-300)] bg-[var(--card-bg)] px-4 py-3 shadow-brand-lg animate-slide-up dark:border-[var(--color-neutral-600)]"
        >
          <span className="text-sm text-[var(--foreground)]">
            {pendingDeletions.length === 1
              ? "Item deleted"
              : `${pendingDeletions.length} items deleted`}
          </span>
          <button
            onClick={undoDeletion}
            className="rounded-lg bg-[var(--color-primary)] px-3 py-1.5 text-sm font-medium text-white transition-all duration-150 ease-out hover:bg-[var(--color-primary-hover)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]/50"
          >
            Undo
          </button>
        </div>
      )}

      {/* Create list modal */}
      <ListModal
        key={`create-${createModalKey}`}
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        onCreateList={(name, icon, color) => {
          createList(name, icon, color);
        }}
      />

      {/* Edit list modal */}
      <ListModal
        key={`edit-${editModalKey}`}
        isOpen={isEditModalOpen}
        onClose={() => setIsEditModalOpen(false)}
        listToEdit={activeList}
        onUpdateList={(id, updates) => {
          updateList(id, updates);
        }}
        onDeleteList={(id) => {
          deleteList(id);
        }}
      />

      {/* Archived lists modal */}
      <ArchivedListsModal
        isOpen={isArchivedModalOpen}
        onClose={() => setIsArchivedModalOpen(false)}
        archivedLists={lists.filter((list) => list.isArchived)}
        onRestoreList={(id) => {
          restoreList(id);
        }}
        onDeleteList={(id) => {
          deleteList(id);
        }}
      />

      {/* Clear list confirmation modal */}
      <ConfirmModal
        isOpen={isClearConfirmOpen}
        onConfirm={confirmClearList}
        onCancel={() => setIsClearConfirmOpen(false)}
        title="Clear List"
        message="Remove all items from this list?"
        confirmLabel="Clear List"
        variant="danger"
      />

      {/* Clear checked items confirmation modal */}
      <ConfirmModal
        isOpen={isClearCheckedConfirmOpen}
        onConfirm={confirmClearCheckedItems}
        onCancel={() => setIsClearCheckedConfirmOpen(false)}
        title="Clear Checked Items"
        message="Remove all checked items from this list?"
        confirmLabel="Clear Checked"
        variant="danger"
      />

      {/* Paste list modal */}
      <PasteListModal
        key={`paste-${pasteModalKey}`}
        isOpen={isPasteModalOpen}
        maxLength={MAX_PASTE_CHARS}
        onCancel={() => setIsPasteModalOpen(false)}
        onSubmit={(text) => {
          setIsPasteModalOpen(false);
          void addPastedList(text);
        }}
      />
    </div>
  );
}
