// SPDX-License-Identifier: GPL-2.0-or-later

import { boot } from "../lib/boot";
import App from "./App.svelte";
import laneCss from "./lane.css?raw";

// Lane stylesheet travels inside the single-file bundle — injected as
// a <style> element rather than emitted as a separate css asset the
// tpl would have to know about.
const style = document.createElement("style");
style.textContent = laneCss;
document.head.appendChild(style);

boot(App);
