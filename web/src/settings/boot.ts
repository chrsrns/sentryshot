// SPDX-License-Identifier: GPL-2.0-or-later

import { mount } from "svelte";
import App from "./App.svelte";

// Boot smoke scaffold — real boot parses #ui-data into stores (later task).
const target = document.getElementById("content") ?? document.body;
mount(App, { target });
