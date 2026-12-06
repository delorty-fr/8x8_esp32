/* 8x8-ui — renderer
 * Pure, transport-agnostic LED-grid rendering, shared by the MagicMirror module and the web app.
 * Builds the 8x8 "LED panel" preview DOM and repaints its 64 cells in place (no DOM churn), so an
 * animation loop can repaint cheaply. Lifted verbatim (logic-wise) from MMM-8x8.js so the two hosts
 * render identically.
 *
 * Exposes window.ESP8x8.renderer. No dependencies, loads as a classic <script> (works in the
 * MagicMirror runtime, which has no bundler, and in the plain web app).
 *
 * MIT Licensed.
 */
(function (global) {
  'use strict';

  var ESP8x8 = global.ESP8x8 = global.ESP8x8 || {};

  // Round to nearest (not truncate) so the legacy float path matches the optimized "rrggbb"
  // format, which is likewise round(c*255). Off by at most 1/255 either way.
  function componentToHex(c) {
    var hex = Math.round(c * 255).toString(16);
    return hex.length === 1 ? '0' + hex : hex;
  }

  function rgbToHex(r, g, b) {
    return componentToHex(r) + componentToHex(g) + componentToHex(b);
  }

  // Resolve a stored pixel to a CSS color string, or null when the cell is OFF. Supports both icon
  // formats so sources can migrate independently:
  //   - optimized: "rrggbb" hex string (off pixel = null)
  //   - legacy:    [r,g,b,a] floats 0..1 (off = absent / fewer than 3 components / alpha <= 0)
  function pixelColor(px) {
    if (typeof px === 'string') {
      return '#' + px;
    }
    if (px != null && px.length >= 3 && !(px.length >= 4 && px[3] <= 0)) {
      return '#' + rgbToHex(px[0], px[1], px[2]);
    }
    return null;
  }

  // Repaint the 64 existing cell nodes of a grid in place (no DOM creation).
  function paintCells(gridEl, icon, animationIndex) {
    var cells = gridEl._cells;
    var frame = 0;
    if (icon.isAnimation) {
      frame = animationIndex % icon.body.icons.length;
    }
    var leds = icon.body.icons[frame];

    var row = 0;
    for (var i = 0; i < 64; i++) {
      var col = i % 8;
      if (i !== 0 && col === 0) {
        row += 1;
      }
      var cell = cells[i];
      var px = leds[row] ? leds[row][col] : null;
      var color = pixelColor(px);
      if (color == null) {
        cell.className = cell._baseClass + ' icon-cell-hidden';
        cell.style.backgroundColor = '';
      } else {
        cell.className = cell._baseClass;
        cell.style.backgroundColor = color;
      }
    }
  }

  // Build a selectable/preview LED panel for an icon. `size` is 'small' | 'medium'. `onClick`
  // (optional) makes the grid clickable. Returns the grid element, with `_cells`/`_icon` stashed
  // on it so the animation loop and selection code can repaint/inspect it in place.
  function buildIconPreview(icon, size, onClick) {
    if (icon == null) {
      icon = {
        id: 0,
        name: '',
        category_name: '',
        isAnimation: false,
        body: { icons: [[[], [], [], [], [], [], [], []]] }
      };
    }

    var gridContainer = document.createElement('div');
    gridContainer.className = 'iconPreview iconPreview-' + size;
    if (icon.name) {
      gridContainer.title = icon.name.trim();   // native tooltip on hover
    }

    var cells = [];
    for (var i = 0; i < 64; i++) {
      var cell = document.createElement('div');
      cell._baseClass = 'icon-cell-' + size;
      cell.className = cell._baseClass;
      cells.push(cell);
      gridContainer.appendChild(cell);
    }
    gridContainer._cells = cells;
    gridContainer._icon = icon;
    paintCells(gridContainer, icon, 0);

    if (onClick) {
      gridContainer.onclick = function () { onClick(icon, gridContainer); };
    }

    return gridContainer;
  }

  ESP8x8.renderer = {
    componentToHex: componentToHex,
    rgbToHex: rgbToHex,
    pixelColor: pixelColor,
    paintCells: paintCells,
    buildIconPreview: buildIconPreview
  };
})(typeof window !== 'undefined' ? window : this);
