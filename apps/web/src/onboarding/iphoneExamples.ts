/**
 * The iPhone examples the "Your iPhone" setup row lists under "Tried with".
 *
 * An example goes in only after an agent ran it end to end on a real phone and
 * the run is recorded in increment 1395's `reports/iphone/examples.md`. While
 * this list is empty the row stays hidden (1395 D-02). Each entry is shown
 * through `tx`, so it also needs a phrase in every locale.
 */
export const IPHONE_PROVEN_EXAMPLES: readonly string[] = [
  // Example 3, run on the App Store app (1395 D-05). Examples 1 and 2 were cut.
  "Walk through the App Store app on the phone and screenshot each screen.",
];

/**
 * The row's one line about stopping (1395 D-07). The shipped example has no stop
 * in it, so the line gives one, and it never says the app asks before posting
 * (D-01): a stop is an instruction to the agent, not something the app enforces.
 */
export const IPHONE_STOP_SENTENCE =
  'Tell the agent where to stop, for example "stop before Share and ask me".';
