// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import { uidReset, htmlToElem } from "../libs/common.js";
import { newModal } from "./modal.js";

test("newModal", () => {
	const modal = newModal("test", [htmlToElem("<span>a</span>")]);
	document.body.replaceChildren(modal.elem);

	let onCloseCalled = false;
	modal.onClose(() => {
		onCloseCalled = true;
	});

	modal.open();

	expect(document.querySelector(".modal").innerHTML).toMatchInlineSnapshot(`
<header class="modal-header flex px-2 bg-color2">
  <span class="w-full text-center text-2 text-color"
        style="padding-left: calc(var(--scale) * 2.5rem);"
  >
    test
  </span>
  <button class="flex m-auto rounded-md bg-color3">
    <img class="icon-filter"
         style="width: calc(var(--scale) * 2.5rem);"
         src="assets/icons/feather/x.svg"
    >
  </button>
</header>
<div class="h-full bg-color3"
     style="overflow-y: visible;"
>
  <span>
    a
  </span>
</div>
`);

	expect(modal.isOpen()).toBe(true);
	expect(onCloseCalled).toBe(false);

	modal.testingCloseBtn.click();
	expect(modal.isOpen()).toBe(false);
	expect(onCloseCalled).toBe(true);
});

