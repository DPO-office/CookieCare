export interface SmoothReportStreamerOptions {
  onUpdate: (text: string) => void;
  onStep?: () => void;
  tickIntervalMs?: number;
}

export interface SmoothReportStreamer {
  pushDelta: (delta: string) => void;
  finish: (finalText?: string) => Promise<void>;
  abort: () => void;
  getTargetLength: () => number;
  getRenderedLength: () => number;
}

const MAX_WORD_CHARS = 40;

/**
 * Advances `fromIndex` forward by `words` whole word tokens along whitespace boundaries,
 * capped so extremely long unbroken strings (URLs, hashes) still stream incrementally.
 */
function advanceByWords(text: string, fromIndex: number, words: number): number {
  let i = fromIndex;
  const len = text.length;
  for (let w = 0; w < words && i < len; w++) {
    while (i < len && /\s/.test(text[i]!)) i++;
    let tokenLen = 0;
    while (i < len && !/\s/.test(text[i]!) && tokenLen < MAX_WORD_CHARS) {
      i++;
      tokenLen++;
    }
  }
  return i;
}

/**
 * Adaptive word-by-word typewriter buffer for live Analyze replies.
 * Smooths bursty SSE chunks into a steady, ChatGPT-like reading cadence and drains
 * cleanly to the authoritative final text when the backend completes.
 */
export function createSmoothReportStreamer(
  options: SmoothReportStreamerOptions
): SmoothReportStreamer {
  const { onUpdate, onStep, tickIntervalMs = 22 } = options;

  let targetText = "";
  let renderedText = "";
  let isCompleted = false;
  let timerId: ReturnType<typeof setInterval> | null = null;
  let finishResolver: (() => void) | null = null;

  const stopTimer = () => {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  };

  const resolveFinish = () => {
    if (finishResolver) {
      finishResolver();
      finishResolver = null;
    }
  };

  const tick = () => {
    const backlog = targetText.length - renderedText.length;

    if (backlog <= 0) {
      if (isCompleted) {
        stopTimer();
        if (renderedText !== targetText) {
          renderedText = targetText;
          onUpdate(targetText);
        }
        resolveFinish();
      }
      return;
    }

    let wordsPerTick: number;
    if (isCompleted) {
      wordsPerTick = renderedText.length === 0
        ? Math.max(2, Math.ceil(backlog / 180))
        : Math.max(3, Math.ceil(backlog / 160));
    } else if (backlog <= 40) {
      wordsPerTick = 1;
    } else if (backlog <= 160) {
      wordsPerTick = 2;
    } else if (backlog <= 450) {
      wordsPerTick = 3;
    } else {
      wordsPerTick = Math.max(4, Math.ceil(backlog / 90));
    }

    const nextLen = advanceByWords(targetText, renderedText.length, wordsPerTick);
    renderedText = nextLen >= targetText.length ? targetText : targetText.slice(0, nextLen);

    onUpdate(renderedText);
    onStep?.();
  };

  const startLoop = () => {
    if (timerId === null) {
      timerId = setInterval(tick, tickIntervalMs);
    }
  };

  return {
    pushDelta(delta: string) {
      if (!delta || isCompleted) return;
      targetText += delta;
      startLoop();
    },

    finish(finalText?: string): Promise<void> {
      const nextTarget = finalText !== undefined && finalText.length > 0 ? finalText : targetText;
      isCompleted = true;

      if (renderedText.length > 0) {
        const renderedTrimmed = renderedText.trimStart();
        const prefix = renderedTrimmed.slice(0, Math.min(40, renderedTrimmed.length));
        if (prefix && !nextTarget.trimStart().startsWith(prefix)) {
          stopTimer();
          targetText = nextTarget;
          renderedText = nextTarget;
          onUpdate(nextTarget);
          resolveFinish();
          return Promise.resolve();
        }
      }

      targetText = nextTarget;

      if (renderedText.length >= targetText.length) {
        stopTimer();
        if (renderedText !== targetText) {
          renderedText = targetText;
          onUpdate(targetText);
        }
        resolveFinish();
        return Promise.resolve();
      }

      return new Promise<void>((resolve) => {
        finishResolver = resolve;
        startLoop();
      });
    },

    abort() {
      stopTimer();
      isCompleted = true;
      resolveFinish();
    },

    getTargetLength: () => targetText.length,
    getRenderedLength: () => renderedText.length,
  };
}
