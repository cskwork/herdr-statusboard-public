/* 첫 화면의 시작점. 다른 페이지의 시작점은 js/pages에 있다. */

import { $ } from "./js/ui/dom.js";
import { setupCopyButtons } from "./js/ui/copy.js";
import { setupTabs } from "./js/ui/tabs.js";
import { setupDemo } from "./js/demo/index.js";

setupDemo();
setupCopyButtons();

const osTabs = setupTabs($("#os-tabs"));
if (/Windows/.test(navigator.userAgent)) osTabs.select("tab-windows");
