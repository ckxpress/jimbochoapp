
/**
 * A photograph of books, turned into something the catalogue can answer.
 *
 * Three ways in, in descending order of how much they can be trusted:
 *
 *   1. A barcode in the frame. An EAN-13 starting 978/979 *is* an ISBN, and
 *      the catalogue is keyed by it, so this is not recognition at all: it
 *      is a lookup, and it is right or it is absent. Read on the device, by
 *      the browser's own BarcodeDetector where there is one and by ean13.js
 *      where there is not (every browser on an iPhone).
 *
 *   2. The photo sent to /api/recognize, where a vision model says whether it
 *      shows spines, a cover or a back, and reads titles, authors and
 *      publishers off it. This is what happens when there is no barcode. It
 *      needs a signed-in member, because each photo costs money.
 *
 *   3. Spine segmentation. The photo is cut into spines on the device
 *      (spine-split.js), and the reader types the two or three characters
 *      they can read off each, or has the optional OCR engine below guess
 *      them. This is what is left when 2 fails or misses a book, and for a
 *      reader who would rather not send a photo of their home anywhere.
 *
 * 2 is the only one in which the photo leaves the device, and the page says
 * so while the photo is being read. It is not kept.
 */

(function () {
  'use strict';

  /* The longest edge the photo is reduced to before anything looks at it.
     A phone camera hands over 4000px, segmentation is O(pixels), and nothing
     downstream is better off for the extra: a spine is ~20px wide at this
     size, which is enough to cut between and enough to read. */
  var WORK_WIDTH = 1400;

  /* The same for the copy that is read for barcodes and by the vision model:
     a shelf's titles need the detail, and more than this is only a slower
     upload. */
  var PHOTO_WIDTH = 2048;

  /* What a strip is scaled to for OCR. Engines trained on scanned pages want
     an x-height of roughly 30px; a spine 25px wide in the photo has to come
     up, not down, and interpolating up genuinely helps the engine. */
  var OCR_STRIP_WIDTH = 220;

  var ShelfScan = {
    /**
     * Decodes the file, corrects its orientation, scales it down, and
     * extracts the single channel the splitter wants.
     *
     * Orientation is not optional. A phone writes the sensor's own pixel
     * order and an EXIF tag saying how to turn it, so a portrait photo
     * arrives on its side — and a shelf on its side has horizontal spines,
     * which the splitter will cut into nonsense. `imageOrientation` makes
     * the browser apply the tag during decode; the <img> fallback below gets
     * it right too, because browsers have applied EXIF to <img> since 2019.
     */
    prepare: function (file, options) {
      var opts = options || {};
      var maxWidth = opts.maxWidth || WORK_WIDTH;

      return decode(file).then(function (bitmap) {
        var scale = Math.min(1, maxWidth / Math.max(bitmap.width, bitmap.height));
        var w = Math.max(1, Math.round(bitmap.width * scale));
        var h = Math.max(1, Math.round(bitmap.height * scale));

        var canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        var ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0, w, h);
        if (bitmap.close) bitmap.close();

        var data = ctx.getImageData(0, 0, w, h).data;
        var gray = new Uint8Array(w * h);
        for (var i = 0, p = 0; i < gray.length; i++, p += 4) {
          // Rec. 601 luma. The exact coefficients do not matter much here,
          // but using a plain average does: it flattens the red/green
          // difference that distinguishes a lot of neighbouring spines.
          gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
        }

        return { canvas: canvas, width: w, height: h, gray: gray };
      });
    },

    /** The photo at the size it is read at. `prepare` takes its canvas again. */
    photo: function (file) {
      return ShelfScan.prepare(file, { maxWidth: PHOTO_WIDTH });
    },

    /** As a JPEG in base64, for /api/recognize. */
    jpeg: function (prepared) {
      return prepared.canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
    },

    /** A small copy to show beside what was read. */
    thumb: function (prepared) {
      var scale = Math.min(1, 800 / Math.max(prepared.width, prepared.height));
      var canvas = document.createElement('canvas');
      canvas.width = Math.round(prepared.width * scale);
      canvas.height = Math.round(prepared.height * scale);
      canvas.getContext('2d').drawImage(prepared.canvas, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.8);
    },

    /**
     * Strips, left to right, each with a picture of itself.
     *
     * The thumbnail is the spine as photographed — upright, not rotated —
     * because the row of them is then a picture of the shelf, and a reader
     * working through it can see at a glance where they are. Rotating them
     * to read the titles sounds helpful and loses that completely.
     */
    split: function (prepared, options) {
      var out = window.splitSpines(
        { gray: prepared.gray, width: prepared.width, height: prepared.height },
        options || {}
      );

      // How far the shelf leans, and over which rows that lean was measured.
      // Carried on every strip because the cut has to lean with it: on a
      // photograph taken a couple of degrees off-square a vertical cut
      // through a leaning boundary puts half of one book and half of the
      // next into the same strip, and the reader is then asked to identify
      // something that does not exist.
      var lean = { shear: out.shear || 0, band: out.band };

      return out.strips.map(function (strip, index) {
        return {
          index: index,
          x0: strip.x0,
          x1: strip.x1,
          width: strip.width,
          score: strip.score,
          lean: lean,
          thumb: crop(prepared.canvas, strip, 260, lean),
          /* Deferred: a canvas per strip at OCR scale is several megabytes
             for a shelf, and most strips never get asked. */
          ocrCanvas: null,
        };
      });
    },

    /** The same strip, scaled up and turned so its text reads across. */
    ocrCanvas: function (prepared, strip) {
      var scale = OCR_STRIP_WIDTH / Math.max(1, strip.width);
      var sw = Math.round(strip.width * scale);
      var sh = Math.round(prepared.height * scale);

      var canvas = document.createElement('canvas');
      // Rotated a quarter turn anticlockwise, so the top of the spine
      // becomes the left of the image and a vertical title reads
      // left-to-right, which is the only direction an engine trained on
      // pages can read.
      canvas.width = sh;
      canvas.height = sw;
      var ctx = canvas.getContext('2d');
      ctx.translate(0, sw);
      ctx.rotate(-Math.PI / 2);
      ctx.scale(scale, scale);
      leanTransform(ctx, prepared.canvas, strip);
      ctx.drawImage(prepared.canvas, 0, 0);
      return canvas;
    },

    /**
     * ISBNs visible in the photograph, as strings; none is an empty list.
     *
     * The browser's detector goes first because it is faster and copes with
     * worse photos. It can also be there and not work (Chrome on a desktop
     * without the system's support), so finding nothing is not taken as an
     * answer: ean13.js looks too.
     */
    barcodes: function (prepared) {
      var own = function () { return window.Ean13.readIsbnBarcodes(prepared); };
      if (typeof window.BarcodeDetector !== 'function') return Promise.resolve().then(own);
      return Promise.resolve()
        .then(function () {
          return new window.BarcodeDetector({ formats: ['ean_13'] }).detect(prepared.canvas);
        })
        .then(function (codes) {
          var seen = {};
          codes.forEach(function (code) {
            // 978/979 is Bookland. Any other EAN-13 is a tin of something.
            var isbn = window.Ean13.isbnFrom(code.rawValue);
            if (isbn) seen[isbn] = true;
          });
          var isbns = Object.keys(seen);
          return isbns.length ? isbns : own();
        })
        .catch(own);
    },

    /**
     * The optional OCR engine.
     *
     * Kept behind this object rather than called directly so that the thing
     * it is optional *about* stays true: every caller handles `state` being
     * 'absent' or 'failed', and the feature is complete without it. Swapping
     * the engine, or moving it off a third-party CDN and into R2 beside the
     * database, is a change to `configure` and nothing else.
     */
    Ocr: {
      state: 'absent', // absent | loading | ready | failed
      error: null,
      _worker: null,
      _config: null,

      /**
       * @param config {{ script, languages, workerPath, corePath, langPath }}
       *        Supplied by the manifest, so where the engine comes from is a
       *        deploy decision and not baked into the page.
       */
      configure: function (config) {
        ShelfScan.Ocr._config = config && config.script ? config : null;
        if (ShelfScan.Ocr._config && ShelfScan.Ocr.state === 'absent') {
          ShelfScan.Ocr.state = 'offered';
        }
      },

      offered: function () {
        return !!ShelfScan.Ocr._config;
      },

      load: function () {
        var Ocr = ShelfScan.Ocr;
        if (Ocr._loading) return Ocr._loading;
        if (!Ocr._config) return Promise.reject(new Error('no OCR engine configured'));

        Ocr.state = 'loading';
        var config = Ocr._config;

        Ocr._loading = loadScript(config.script)
          .then(function () {
            if (!window.Tesseract || typeof window.Tesseract.createWorker !== 'function') {
              throw new Error('engine loaded but exported nothing usable');
            }
            var options = {};
            if (config.workerPath) options.workerPath = config.workerPath;
            if (config.corePath) options.corePath = config.corePath;
            if (config.langPath) options.langPath = config.langPath;
            return window.Tesseract.createWorker(config.languages || 'chi_tra', 1, options);
          })
          .then(function (worker) {
            Ocr._worker = worker;
            Ocr.state = 'ready';
            return worker;
          })
          .catch(function (err) {
            // A failure here is not a failure of the feature. The strips are
            // still there and still answerable by hand, so this is recorded
            // and surfaced as a missing convenience.
            Ocr.state = 'failed';
            Ocr.error = err;
            Ocr._loading = null;
            throw err;
          });

        return Ocr._loading;
      },

      /** @returns Promise<string> whatever was read, however wrong. */
      read: function (canvas) {
        return ShelfScan.Ocr.load().then(function (worker) {
          return worker.recognize(canvas).then(function (result) {
            return (result && result.data && result.data.text) || '';
          });
        });
      },
    },
  };

  /* ---------------- pieces ---------------- */

  function decode(file) {
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () {
        // Safari rejected `imageOrientation` for years rather than ignoring
        // it, so a browser that refuses the option still gets a decode.
        return createImageBitmap(file).catch(viaImgElement(file));
      });
    }
    return viaImgElement(file)();
  }

  function viaImgElement(file) {
    return function () {
      return new Promise(function (resolve, reject) {
        var url = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function () {
          URL.revokeObjectURL(url);
          resolve(img);
        };
        img.onerror = function () {
          URL.revokeObjectURL(url);
          reject(new Error('could not read that image'));
        };
        img.src = url;
      });
    };
  }

  /** One strip as a data URL, upright and de-leaned, at most maxHeight tall. */
  function crop(source, strip, maxHeight, lean) {
    var scale = Math.min(1, maxHeight / source.height);
    var w = Math.max(1, Math.round(strip.width * scale));
    var h = Math.max(1, Math.round(source.height * scale));

    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);
    leanTransform(ctx, source, { x0: strip.x0, lean: lean });
    ctx.drawImage(source, 0, 0);

    // JPEG, not PNG: a photograph of a spine is a photograph, and a shelf of
    // forty PNG strips is several megabytes of data URL held in the DOM.
    return canvas.toDataURL('image/jpeg', 0.75);
  }

  /**
   * Shifts and leans the source so the strip lands square on the canvas.
   *
   * The splitter measures a boundary's drift as `shear` pixels across the
   * band it looked at, with no drift at the band's middle. Undoing it is a
   * horizontal skew: a row's sample point moves by shear × (how far down the
   * band it is, from the middle). Written as a matrix rather than a loop so
   * the browser does it in the compositor and the result is interpolated
   * rather than stepped.
   */
  function leanTransform(ctx, source, strip) {
    var lean = strip.lean;
    var shear = lean && lean.shear ? lean.shear : 0;
    if (!shear || !lean.band) {
      ctx.translate(-strip.x0, 0);
      return;
    }
    var top = lean.band[0];
    var bandH = Math.max(1, lean.band[1] - lean.band[0]);
    // x_dest = x_src − x0 − shear × ((y − top) / bandH − 0.5)
    ctx.transform(1, 0, -shear / bandH, 1, shear * (top / bandH + 0.5) - strip.x0, 0);
  }

  var scripts = {};
  function loadScript(src) {
    if (scripts[src]) return scripts[src];
    scripts[src] = new Promise(function (resolve, reject) {
      var tag = document.createElement('script');
      tag.src = src;
      tag.async = true;
      tag.onload = function () { resolve(); };
      tag.onerror = function () {
        reject(new Error('could not load ' + src));
      };
      document.head.appendChild(tag);
    });
    return scripts[src];
  }

  window.ShelfScan = ShelfScan;
})();
