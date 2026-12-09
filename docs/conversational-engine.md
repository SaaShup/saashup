# SaaShup conversational engine

The assistant is a small, deterministic engine that interprets a limited set of SaaShup requests in the browser. It does not use a language model, download model files, or require a GPU. It uses the signed-in user's existing access through the assistant MCP bridge.

## First version

- Recognize greetings and help, lists of instances or templates, the signed-in account, and the SaaShup version. Listing requests accept a single typo per recognized listing verb or resource word. The first version supports English phrases.
- Recognize requests to restart, start, stop, kill, or delete an instance when the request contains exactly one full name from the latest successful instance listing.
- Ask the user to list instances and provide one name when the target is missing or ambiguous. Do not infer a target, choose between multiple actions, or act on a negated request.
- Run a recognized action immediately. Restart waits for the existing readiness result.
- Use only tools available to the user's account. The server remains responsible for authorization, ownership checks, request validation, and response sanitization.
- Keep conversation state and the last instance list in the current page; do not persist them. Unsupported requests receive a description of supported requests.

## Extension points

Add intents and example phrases to `public/js/conversation-engine.js` with tests for ambiguity, negation, and missing permissions. New write intents must use explicit user-supplied values, and remain subject to server-side authorization. Add richer multi-turn clarification or additional languages only with explicit rules and tests; the first version does not understand arbitrary natural language or remember a pending action.
