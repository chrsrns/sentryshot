// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import { htmlToElem, escapeHtml } from "../libs/common.js";

/**
 * @typedef {Object} Modal
 * @property {Element} elem
 * @property {Element} $content
 * @property {() => void} open
 * @property {() => void} close
 * @property {(func: () => void) => void} onClose
 * @property {() => boolean} isOpen
 * @property {HTMLButtonElement} testingCloseBtn
 */

/**
 * @param {string} label
 * @param {Element[]} content
 * @return {Modal}
 */
function newModal(label, content = []) {
	/** @type {() => void} */
	let onClose;

	/** @type {HTMLButtonElement} */
	// @ts-ignore
	const $closeBtn = htmlToElem(/* HTML */ `
		<button class="flex m-auto rounded-md bg-color3">
			<img
				class="icon-filter"
				style="width: calc(var(--scale) * 2.5rem);"
				src="assets/icons/feather/x.svg"
			/>
		</button>
	`);
	const $content = htmlToElem(
		/* HTML */ ` <div class="h-full bg-color3" style="overflow-y: visible;"></div> `,
		content,
	);
	const $label = htmlToElem(/* HTML */ `
		<span
			class="w-full text-center text-2 text-color"
			style="padding-left: calc(var(--scale) * 2.5rem);"
		></span>
	`);
	$label.textContent = label;

	const elem = htmlToElem(
		/* HTML */ `
			<div
				class="w-full h-full"
				style="
					position: fixed;
					top: 0;
					left: 0;
					z-index: 20;
					display: none;
					overflow-y: auto;
					background-color: rgb(0 0 0 / 40%);
				"
			></div>
		`,
		[
			htmlToElem(
				//
				`<div class="modal flex"></div>`,
				[
					htmlToElem(
						`<header class="modal-header flex px-2 bg-color2"></header>`,
						[$label, $closeBtn],
					),
					$content,
				],
			),
		],
	);
	/** @type {Element} */
	let prevActiveElement;
	const close = () => {
		elem.classList.remove("modal-open");
		if (document.body.contains(prevActiveElement)) {
			// @ts-ignore
			prevActiveElement.focus();
		}
		if (onClose) {
			onClose();
		}
	};
	$closeBtn.onclick = close;

	return {
		elem,
		$content,
		open() {
			prevActiveElement = document.activeElement;
			elem.classList.add("modal-open");
		},
		close,
		onClose(func) {
			onClose = func;
		},
		isOpen() {
			return elem.classList.contains("modal-open");
		},
		testingCloseBtn: $closeBtn,
	};
}

/**
 * @callback NewModalSelectFunc
 * @param {string} name
 * @param {string[]} options
 * @param {(name: string) => void} onSelect
 * @param {Element} $parent
 * @return {ModalSelect}
 */

/**
 * @typedef {Object} ModalSelect
 * @property {() => void} open
 * @property {(v: string) => void} set
 * @property {() => boolean} isOpen
 */


export { newModal };
