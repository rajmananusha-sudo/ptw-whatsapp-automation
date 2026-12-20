plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.ptw.automation"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.ptw.automation"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }

    buildFeatures {
        buildConfig = true
    }

    flavorDimensions += "role"
    productFlavors {
        create("admin") {
            dimension = "role"
            applicationId = "com.ptw.automation.admin"
            resValue("string", "app_name", "Indus Africa PTW Admin")
            buildConfigField("String", "DEFAULT_URL", "\"https://indus-africa-ptw.raj-man-anusha.workers.dev/\"")
            buildConfigField("boolean", "FIELD_LOCKED", "false")
        }
        create("field") {
            dimension = "role"
            applicationId = "com.ptw.automation.field"
            resValue("string", "app_name", "Indus Africa PTW")
            buildConfigField("String", "DEFAULT_URL", "\"https://indus-africa-ptw.raj-man-anusha.workers.dev/field\"")
            buildConfigField("boolean", "FIELD_LOCKED", "true")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.webkit:webkit:1.12.1")
}
