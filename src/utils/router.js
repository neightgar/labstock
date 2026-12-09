/**
 * Express 4 does not forward rejected promises to the error handler: an async
 * route handler that throws leaves the request hanging forever.
 *
 * `createRouter()` returns a plain Express router whose route handlers are
 * wrapped with `wrapAsync()`, so any rejection reaches the centralized error
 * handler in app.js. Synchronous handlers and 4-argument error handlers keep
 * their behaviour.
 */
const express = require("express");

const METHODS = ["get", "post", "put", "patch", "delete", "all"];

function wrapAsync(handler) {
  if (typeof handler !== "function" || handler.length >= 4) return handler;

  return function wrapped(req, res, next) {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function createRouter() {
  const router = express.Router();

  for (const method of METHODS) {
    const original = router[method].bind(router);
    router[method] = (path, ...handlers) => original(path, ...handlers.map(wrapAsync));
  }

  return router;
}

module.exports = { createRouter, wrapAsync };
