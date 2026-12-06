<!-- SPDX-License-Identifier: GPL-2.0-or-later -->

<!DOCTYPE html>
{% include "html" %}
<head>
	{% include "meta" %}
	<link rel="preload" href="assets/scripts/logs.js" as="script" crossorigin />
	<link rel="preload" href="assets/scripts/libs/common.js" as="script" crossorigin />
	<link rel="preload" href="assets/scripts/libs/time.js" as="script" crossorigin />
	<link
		rel="preload"
		href="assets/scripts/components/form.js"
		as="script"
		crossorigin
	/>
	<link
		rel="preload"
		href="assets/scripts/components/modal.js"
		as="script"
		crossorigin
	/>
	<script type="application/json" id="ui-data">{{ ui_data }}</script>
	<script type="module" defer>
		import { init } from "./assets/scripts/logs.js";
		const uiData = JSON.parse(document.getElementById("ui-data").textContent);
		window.uiData = uiData;
		init(uiData);
	</script>
	<script type="module" src="assets/dist/chrome.js" defer></script>
</head>
<body class="flex" style="height: 100dvh; margin: 0; background-color: var(--color0)">
	{% include "sidebar" %}
	<div
		id="content"
		class="js-content absolute flex w-full h-full bg-color2"
		style="box-sizing: border-box; overflow-x: hidden"
	>
		<div
			class="log-sidebar js-sidebar shrink-0 h-full"
			style="overflow-y: auto"
		></div>
		<div class="log-list-wrapper js-list bg-color3">
			<div id="log-menubar" class="bg-color2" style="height: var(--topbar-height)">
				<nav class="js-back" style="width: calc(var(--scale) * 4.7rem)">
					<img
						class="p-2 icon-filter"
						style="
							width: calc(var(--scale) * 3.7rem);
							height: calc(var(--scale) * 3.7rem);
						"
						src="assets/icons/feather/arrow-left.svg"
					/>
				</nav>
			</div>
			<div
				id="js-log-lists"
				class="text-color bg-color3"
				style="
					font-size: calc(var(--scale) * 1rem);
					word-wrap: break-word;
					overflow-y: auto;
				"
			></div>
		</div>
	</div>
</body>
{% include "html2" %}
