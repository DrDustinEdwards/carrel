// Every screen the harness opens, in the order they are shown: shared by check-a11y.mjs (the accessibility scan) and
// screens.mjs (screenshots for a human to look at).

import { DESK_SCREENS } from "./screens-desk.mjs";
import { POST_SCREENS } from "./screens-posts.mjs";

export const SCREENS = [...DESK_SCREENS, ...POST_SCREENS];
