"""Start FastAPI using the same environment as the market worker."""

import os
import uvicorn


if __name__ == "__main__":
    uvicorn.run("backend.main:app", host=os.environ.get("HOST", "127.0.0.1"),
                port=int(os.environ.get("PORT", "3000")), workers=1,
                proxy_headers=False, timeout_graceful_shutdown=15,
                ws_max_size=4096, ws_max_queue=16)
