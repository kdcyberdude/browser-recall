"""browser_recall: the core of Browser Recall, used by the Recall Server and by Halo's training/eval harness.

    browser_recall.store      Recall DB: the SQLite capture store (requests, pages, events, cookies, episodes)
    browser_recall.recorder   CDPRecorder: records a Chrome/Brave/Chromium over CDP into the store, runs live actions
    browser_recall.mcp_tools  RecallService: the 2 MCP tools (`query`, `request`) and their JSON-RPC handler
    browser_recall.snapshot   compact page snapshot (JS + text renderer)
    browser_recall.page_js    in-page JS shared with the Node daemon's replay (replay-page-js.json)
"""
__version__ = "0.2.0"
