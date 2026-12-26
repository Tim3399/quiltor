"""The white space the wire contracts know, which is not the one `str.strip()` knows."""

# What `\s` and `String.prototype.trim` take as white space in ECMAScript: the set the wire
# schemas and the client judge edges by.
ECMASCRIPT_WHITESPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)

__all__ = ["ECMASCRIPT_WHITESPACE"]
