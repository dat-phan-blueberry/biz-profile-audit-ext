/**
 * Hook chạy ở MAIN world trên tab ChatGPT: bắt ảnh do trang tải/tạo ra ở tầng dữ liệu
 * (fetch, XMLHttpRequest, URL.createObjectURL) và gửi sang content script qua window.postMessage.
 * Không phụ thuộc cấu trúc HTML của ChatGPT — ChatGPT đổi giao diện vẫn nhận được ảnh.
 */
(() => {
  if (window.__diabaPosterNetHook) return;
  window.__diabaPosterNetHook = true;

  const MIN_IMAGE_BYTES = 4 * 1024;
  const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

  function postImage(buffer, type, source) {
    try {
      if (!buffer || buffer.byteLength < MIN_IMAGE_BYTES || buffer.byteLength > MAX_IMAGE_BYTES) return;
      if (!/^image\//i.test(type || "")) return;
      window.postMessage(
        { __diabaPosterImage: true, buffer, type, source: String(source || "").slice(0, 300) },
        "*",
        [buffer]
      );
    } catch {
      // không gửi được thì bỏ qua
    }
  }

  function captureBlob(blobPromise, source) {
    Promise.resolve(blobPromise)
      .then(async (blob) => {
        if (!blob || !(blob instanceof Blob)) return;
        if (!/^image\//i.test(blob.type || "")) return;
        if (blob.size < MIN_IMAGE_BYTES || blob.size > MAX_IMAGE_BYTES) return;
        postImage(await blob.arrayBuffer(), blob.type, source);
      })
      .catch(() => {});
  }

  try {
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (input, init) {
        const promise = origFetch.apply(this, arguments);
        try {
          const url = typeof input === "string" ? input : input && input.url ? input.url : "";
          promise.then((response) => {
            try {
              if (!response || !response.ok) return;
              const contentType = (response.headers.get("content-type") || "").split(";")[0].trim();
              if (!/^image\//i.test(contentType)) return;
              const length = Number(response.headers.get("content-length") || 0);
              if (length && length < MIN_IMAGE_BYTES) return;
              captureBlob(response.clone().blob(), `fetch:${url}`);
            } catch {
              // bỏ qua
            }
          }, () => {});
        } catch {
          // bỏ qua
        }
        return promise;
      };
    }
  } catch {
    // không hook được fetch
  }

  try {
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (object) {
      const url = origCreateObjectURL(object);
      try {
        if (object instanceof Blob && /^image\//i.test(object.type || "")) {
          captureBlob(object, "objectURL");
        }
      } catch {
        // bỏ qua
      }
      return url;
    };
  } catch {
    // không hook được URL.createObjectURL
  }

  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        this.__diabaPosterUrl = String(url || "");
      } catch {
        // bỏ qua
      }
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        this.addEventListener("load", () => {
          try {
            if (this.status < 200 || this.status >= 300) return;
            const contentType = (this.getResponseHeader("content-type") || "").split(";")[0].trim();
            if (this.response instanceof Blob) {
              if (/^image\//i.test(this.response.type || contentType)) {
                captureBlob(Promise.resolve(this.response), `xhr:${this.__diabaPosterUrl || ""}`);
              }
            } else if (this.response instanceof ArrayBuffer && /^image\//i.test(contentType)) {
              postImage(this.response.slice(0), contentType, `xhr:${this.__diabaPosterUrl || ""}`);
            }
          } catch {
            // bỏ qua
          }
        });
      } catch {
        // bỏ qua
      }
      return origSend.apply(this, arguments);
    };
  } catch {
    // không hook được XMLHttpRequest
  }
})();
