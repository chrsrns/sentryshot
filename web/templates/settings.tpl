<!-- SPDX-License-Identifier: GPL-2.0-or-later -->

<!DOCTYPE html>
{% include "html" %}
<head>
	{% include "meta" %}
	<script type="application/json" id="ui-data">{{ ui_data }}</script>
	<script type="module" src="assets/dist/settings.js" defer></script>
	<script type="module" src="assets/dist/chrome.js" defer></script>
</head>
<body class="flex" style="height: 100dvh; margin: 0; background-color: var(--color0)">
	{% include "sidebar" %}
	<div
		id="content"
		class="js-content absolute flex w-full h-full"
		style="box-sizing: border-box; overflow-x: hidden"
	></div>
</body>
{% include "html2" %}
