# wireguard-android's GoBackend: JNI entry points and the VpnService named in its manifest.
-keep class com.wireguard.android.backend.** { *; }
-keep class com.wireguard.crypto.** { *; }
-keep class com.wireguard.config.** { *; }
# kotlinx.serialization: the generated serializers of the core models.
-keepclassmembers class io.github.devpatf.warrener.core.** {
    *** Companion;
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class io.github.devpatf.warrener.core.**$$serializer { *; }
# OkHttp's optional platform classes.
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
