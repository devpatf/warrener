plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

// -PwarrenerVersion=1.2.3 (release tag) → versionName 1.2.3, versionCode 1_02_03_99 (pre-releases -rc.N: …N).
val warrenerVersion = (findProperty("warrenerVersion") as String?)?.removePrefix("v")?.ifBlank { null } ?: "0.0.0-dev"

fun versionCodeOf(v: String): Int {
    val m = Regex("""^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z]+\.?(\d+)?)?""").find(v) ?: return 1
    val (maj, min, pat, pre) = m.destructured
    val p = when {
        !v.contains('-') -> 99
        pre.isEmpty() -> 0
        else -> pre.toInt().coerceIn(0, 98)
    }
    return (maj.toInt() * 1_000_000 + min.toInt() * 10_000 + pat.toInt() * 100 + p).coerceAtLeast(1)
}

android {
    namespace = "io.github.devpatf.warrener"
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "io.github.devpatf.warrener"
        minSdk = 29
        targetSdk = 36
        versionCode = versionCodeOf(warrenerVersion)
        versionName = warrenerVersion
    }

    // Release signing from the environment (CI secrets); without it the release APK stays unsigned.
    val keystore = System.getenv("ANDROID_KEYSTORE")
    if (!keystore.isNullOrEmpty()) {
        signingConfigs {
            create("release") {
                storeFile = file(keystore)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")?.ifEmpty { null } ?: System.getenv("ANDROID_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    lint {
        abortOnError = true
        checkReleaseBuilds = true
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi", "ObsoleteSdkInt")
    }

    // No Google dependency metadata blob in the APK (F-Droid / IzzyOnDroid friendly).
    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
}

kotlin {
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }
}

dependencies {
    implementation(project(":core"))
    implementation(libs.wireguard.tunnel)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.core.ktx)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.lifecycle.process)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    debugImplementation(libs.compose.ui.tooling)
    implementation(libs.browser)
    implementation(libs.work.runtime)
    implementation(libs.tink.android)
}
