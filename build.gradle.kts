plugins {
    kotlin("jvm") version "2.5.0"
    kotlin("plugin.serialization") version "2.5.0"
    application
}

group = "com.eyas.jarvis"
version = "0.1.0"

kotlin {
    jvmToolchain(27)
}

repositories {
    mavenCentral()
    maven { url = uri("https://jitpack.io") }
}

dependencies {
    // Kobalt (Kotlin wrapper over JDA 6.8.0) — dogfooding!
    implementation("com.github.Mstr0A:Kobalt:0.0.38-hotfix")

    // DAVE E2EE voice encryption for JDA 6.x (Java 25+ FFM)
    implementation("club.minnced:jdave-api:0.1.9")
    implementation("club.minnced:jdave-native-linux-x86-64:0.1.9")

    // JSON & env config
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    implementation("io.github.cdimascio:dotenv-kotlin:6.5.1")

    // Testing
    testImplementation(kotlin("test"))
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
}

application {
    mainClass.set("com.eyas.jarvis.MainKt")
    applicationDefaultJvmArgs = listOf("--enable-native-access=ALL-UNNAMED")
}

tasks.test {
    useJUnitPlatform()
    jvmArgs("--enable-native-access=ALL-UNNAMED")
}
