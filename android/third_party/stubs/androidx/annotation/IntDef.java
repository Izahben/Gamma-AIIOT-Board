package androidx.annotation;
/** Compile-time stand-in: the USB library only uses this to document its constants. */
public @interface IntDef { int[] value() default {}; boolean flag() default false; }
