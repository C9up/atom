#include "atom_jsi.h"

#include <host/jshost.h>

#include <cmath>
#include <cstring>
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "atom_ffi.h"

namespace atom {

using namespace facebook;

namespace {

// The largest precision the engine accepts from N-API (a u32): anything else
// is refused here rather than wrapped. The engine bounds the work itself.
constexpr double kMaxU32 = 4294967295.0;

// A refusal of this module starts with its code, as the engine's own do
// (`E_ATOM_<REASON>: message`), so the TypeScript side raises the matching
// `errors.E_ATOM_*` from the code. A scale or an exponent refusal carries
// what its TypeScript class prints after "Invalid scale: " or
// "Invalid exponent: ".
constexpr const char* kInvalidScale = "E_ATOM_INVALID_SCALE";
constexpr const char* kInvalidExponent = "E_ATOM_INVALID_EXPONENT";
constexpr const char* kBadProgram = "E_ATOM_BULK_BAD_PROGRAM";

std::string refusal(const char* code, const std::string& message) {
  return std::string(code) + ": " + message;
}

AtomStr view(const std::string& s) {
  return AtomStr{reinterpret_cast<const uint8_t*>(s.data()), s.size()};
}

std::vector<AtomStr> views(const std::vector<std::string>& values) {
  std::vector<AtomStr> out;
  out.reserve(values.size());
  for (const auto& v : values) {
    out.push_back(view(v));
  }
  return out;
}

struct Taken {
  bool ok;
  std::string text;
};

Taken take(AtomOut out) {
  Taken t{out.ok, std::string(reinterpret_cast<const char*>(out.ptr), out.len)};
  atom_ffi_free(out);
  return t;
}

std::string orThrow(jsi::Runtime& rt, AtomOut out) {
  auto t = take(out);
  if (!t.ok) {
    throw jsi::JSError(rt, t.text);
  }
  return t.text;
}

std::optional<uint32_t> asU32(double value) {
  if (!(value >= 0 && value <= kMaxU32) || std::floor(value) != value) {
    return std::nullopt;
  }
  return static_cast<uint32_t>(value);
}

std::optional<int32_t> asI32(double value) {
  if (!(value >= std::numeric_limits<int32_t>::min() && value <= std::numeric_limits<int32_t>::max()) ||
      std::floor(value) != value) {
    return std::nullopt;
  }
  return static_cast<int32_t>(value);
}

std::string notU32(const char* what) {
  return std::string(what) + " must be an integer in [0, 4294967295]";
}

uint32_t u32OrThrow(jsi::Runtime& rt, double value, const char* code, const char* what) {
  auto v = asU32(value);
  if (!v) {
    throw jsi::JSError(rt, refusal(code, notU32(what)));
  }
  return *v;
}

std::vector<std::string> lines(const std::string& text) {
  std::vector<std::string> out;
  if (text.empty()) {
    return out;
  }
  size_t start = 0;
  while (true) {
    size_t end = text.find('\n', start);
    out.push_back(text.substr(start, end == std::string::npos ? std::string::npos : end - start));
    if (end == std::string::npos) {
      return out;
    }
    start = end + 1;
  }
}

/// A typed array's elements, in place: its kind checked by element size and
/// constructor, its extent checked against the buffer it views.
template <typename T>
std::pair<const T*, size_t> typedArray(jsi::Runtime& rt, const jsi::Object& array, const char* kind) {
  auto ctor = array.getProperty(rt, "constructor");
  bool named = ctor.isObject() &&
      ctor.asObject(rt).getProperty(rt, "name").isString() &&
      ctor.asObject(rt).getProperty(rt, "name").asString(rt).utf8(rt) == kind;
  auto buffer = array.getProperty(rt, "buffer");
  if (!named || !buffer.isObject() || !buffer.asObject(rt).isArrayBuffer(rt)) {
    throw jsi::JSError(rt, refusal(kBadProgram, std::string("expected a ") + kind));
  }
  auto arrayBuffer = buffer.asObject(rt).getArrayBuffer(rt);
  double offset = array.getProperty(rt, "byteOffset").asNumber();
  double length = array.getProperty(rt, "length").asNumber();
  size_t size = arrayBuffer.size(rt);
  if (offset < 0 || length < 0 || offset + length * sizeof(T) > static_cast<double>(size)) {
    throw jsi::JSError(rt, refusal(kBadProgram, std::string("a ") + kind + " beyond its buffer"));
  }
  auto base = arrayBuffer.data(rt) + static_cast<size_t>(offset);
  return {reinterpret_cast<const T*>(base), static_cast<size_t>(length)};
}

/// Argument `i` as a string, or a refusal that names it.
std::string text(jsi::Runtime& rt, const jsi::Value* args, size_t count, size_t i, const char* what) {
  if (i >= count || !args[i].isString()) {
    throw jsi::JSError(rt, std::string("[atom] ") + what + " must be a string");
  }
  return args[i].getString(rt).utf8(rt);
}

double number(jsi::Runtime& rt, const jsi::Value* args, size_t count, size_t i, const char* what) {
  if (i >= count || !args[i].isNumber()) {
    throw jsi::JSError(rt, std::string("[atom] ") + what + " must be a number");
  }
  return args[i].getNumber();
}

jsi::Object object(jsi::Runtime& rt, const jsi::Value* args, size_t count, size_t i, const char* what) {
  if (i >= count || !args[i].isObject()) {
    throw jsi::JSError(rt, std::string("[atom] ") + what + " must be an object");
  }
  return args[i].getObject(rt);
}

std::vector<std::string> texts(jsi::Runtime& rt, const jsi::Value* args, size_t count, size_t i, const char* what) {
  auto array = object(rt, args, count, i, what);
  if (!array.isArray(rt)) {
    throw jsi::JSError(rt, std::string("[atom] ") + what + " must be an array of strings");
  }
  auto a = array.getArray(rt);
  std::vector<std::string> out;
  size_t n = a.size(rt);
  out.reserve(n);
  for (size_t k = 0; k < n; ++k) {
    auto v = a.getValueAtIndex(rt, k);
    if (!v.isString()) {
      throw jsi::JSError(rt, std::string("[atom] ") + what + " must be an array of strings");
    }
    out.push_back(v.getString(rt).utf8(rt));
  }
  return out;
}

jsi::Value array(jsi::Runtime& rt, const std::vector<std::string>& values) {
  jsi::Array out(rt, values.size());
  for (size_t k = 0; k < values.size(); ++k) {
    out.setValueAtIndex(rt, k, jsi::String::createFromUtf8(rt, values[k]));
  }
  return out;
}

jsi::Value string(jsi::Runtime& rt, const std::string& value) {
  return jsi::String::createFromUtf8(rt, value);
}

/// A promise and the two functions that settle it; touched on the JS thread only.
struct Pending {
  jsi::Value resolve;
  jsi::Value reject;
};

/// A new promise, and what settles it once a worker thread is done.
std::pair<jsi::Value, std::shared_ptr<Pending>> promise(jsi::Runtime& rt) {
  auto pending = std::make_shared<Pending>();
  auto executor = jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, "executor"), 2,
      [pending](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args, size_t count) {
        pending->resolve = jsi::Value(rt, args[0]);
        pending->reject = jsi::Value(rt, args[1]);
        return jsi::Value::undefined();
      });
  auto made = rt.global().getPropertyAsFunction(rt, "Promise").callAsConstructor(rt, executor);
  return {std::move(made), std::move(pending)};
}

/// Runs `work` on a worker thread, then settles the promise on the JS thread.
/// The worker owns the inputs and never touches JSI: the promise's functions
/// travel back to the JS thread inside the posted task.
template <typename Work>
jsi::Value offThread(jsi::Runtime& rt, Work work) {
  auto [made, pending] = promise(rt);
  std::thread([pending = std::move(pending), work = std::move(work)]() mutable {
    Taken t = work();
    jshost::post([pending = std::move(pending), t = std::move(t)](jsi::Runtime& rt) {
      if (t.ok) {
        pending->resolve.getObject(rt).getFunction(rt).call(rt, array(rt, lines(t.text)));
      } else {
        auto error = rt.global().getPropertyAsFunction(rt, "Error").callAsConstructor(rt, string(rt, t.text));
        pending->reject.getObject(rt).getFunction(rt).call(rt, error);
      }
    });
  }).detach();
  return std::move(made);
}

void define(jsi::Runtime& rt, jsi::Object& target, const char* name, unsigned arity, jsi::HostFunctionType body) {
  target.setProperty(
      rt, name, jsi::Function::createFromHostFunction(rt, jsi::PropNameID::forAscii(rt, name), arity, std::move(body)));
}

#define ATOM_ARGS jsi::Runtime &rt, const jsi::Value &, const jsi::Value *args, size_t count

} // namespace

void install(jsi::Runtime& rt) {
  jsi::Object atom(rt);
  define(rt, atom, "add", 2, [](ATOM_ARGS) {
    return string(rt, orThrow(rt, atom_ffi_add(view(text(rt, args, count, 0, "a")), view(text(rt, args, count, 1, "b")))));
  });
  define(rt, atom, "sub", 2, [](ATOM_ARGS) {
    return string(rt, orThrow(rt, atom_ffi_sub(view(text(rt, args, count, 0, "a")), view(text(rt, args, count, 1, "b")))));
  });
  define(rt, atom, "mul", 2, [](ATOM_ARGS) {
    return string(rt, orThrow(rt, atom_ffi_mul(view(text(rt, args, count, 0, "a")), view(text(rt, args, count, 1, "b")))));
  });
  define(rt, atom, "div", 4, [](ATOM_ARGS) {
    auto a = text(rt, args, count, 0, "a");
    auto b = text(rt, args, count, 1, "b");
    auto precision = u32OrThrow(rt, number(rt, args, count, 2, "precision"), kInvalidScale, "precision");
    auto mode = text(rt, args, count, 3, "mode");
    return string(rt, orThrow(rt, atom_ffi_div(view(a), view(b), precision, view(mode))));
  });
  define(rt, atom, "rem", 2, [](ATOM_ARGS) {
    return string(rt, orThrow(rt, atom_ffi_rem(view(text(rt, args, count, 0, "a")), view(text(rt, args, count, 1, "b")))));
  });
  define(rt, atom, "pow", 4, [](ATOM_ARGS) {
    auto a = text(rt, args, count, 0, "a");
    auto e = asI32(number(rt, args, count, 1, "exp"));
    if (!e) {
      throw jsi::JSError(rt, refusal(kInvalidExponent, "exp must be a 32-bit integer"));
    }
    auto precision = u32OrThrow(rt, number(rt, args, count, 2, "precision"), kInvalidScale, "precision");
    auto mode = text(rt, args, count, 3, "mode");
    return string(rt, orThrow(rt, atom_ffi_pow(view(a), *e, precision, view(mode))));
  });
  define(rt, atom, "sqrt", 2, [](ATOM_ARGS) {
    auto a = text(rt, args, count, 0, "a");
    auto precision = u32OrThrow(rt, number(rt, args, count, 1, "precision"), kInvalidScale, "precision");
    return string(rt, orThrow(rt, atom_ffi_sqrt(view(a), precision)));
  });
  define(rt, atom, "sum", 1, [](ATOM_ARGS) {
    auto values = texts(rt, args, count, 0, "values");
    auto v = views(values);
    return string(rt, orThrow(rt, atom_ffi_sum(v.data(), v.size())));
  });
  define(rt, atom, "dot", 2, [](ATOM_ARGS) {
    auto a = texts(rt, args, count, 0, "a");
    auto b = texts(rt, args, count, 1, "b");
    auto va = views(a);
    auto vb = views(b);
    return string(rt, orThrow(rt, atom_ffi_dot(va.data(), va.size(), vb.data(), vb.size())));
  });
  define(rt, atom, "cmp", 2, [](ATOM_ARGS) {
    auto a = text(rt, args, count, 0, "a");
    auto b = text(rt, args, count, 1, "b");
    return jsi::Value(std::stod(orThrow(rt, atom_ffi_cmp(view(a), view(b)))));
  });
  define(rt, atom, "runBulk", 3, [](ATOM_ARGS) {
    auto values = object(rt, args, count, 0, "values");
    auto program = object(rt, args, count, 2, "program");
    auto [data, n] = typedArray<int64_t>(rt, values, "BigInt64Array");
    auto [code, codeCount] = typedArray<int32_t>(rt, program, "Int32Array");
    auto rows = u32OrThrow(rt, number(rt, args, count, 1, "rows"), kBadProgram, "rows");
    return array(rt, lines(orThrow(rt, atom_ffi_run_bulk(data, n, rows, code, codeCount))));
  });
  define(rt, atom, "runBulkAsync", 3, [](ATOM_ARGS) -> jsi::Value {
    auto values = object(rt, args, count, 0, "values");
    auto program = object(rt, args, count, 2, "program");
    // Copied on the JS thread: the arrays may change once this returns.
    auto [data, n] = typedArray<int64_t>(rt, values, "BigInt64Array");
    auto [code, codeCount] = typedArray<int32_t>(rt, program, "Int32Array");
    auto rows = u32OrThrow(rt, number(rt, args, count, 1, "rows"), kBadProgram, "rows");
    std::vector<int64_t> column(data, data + n);
    std::vector<int32_t> bytecode(code, code + codeCount);
    return offThread(rt, [column = std::move(column), bytecode = std::move(bytecode), rows]() {
      return take(atom_ffi_run_bulk(column.data(), column.size(), rows, bytecode.data(), bytecode.size()));
    });
  });
  rt.global().setProperty(rt, "__atom", atom);
}

} // namespace atom
