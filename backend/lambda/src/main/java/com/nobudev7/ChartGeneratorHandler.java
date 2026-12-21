package com.nobudev7;

import com.amazonaws.services.lambda.runtime.Context;
import com.amazonaws.services.lambda.runtime.RequestHandler;
import software.amazon.awssdk.core.ResponseInputStream;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;
import software.amazon.awssdk.services.dynamodb.model.AttributeValue;
import software.amazon.awssdk.services.dynamodb.model.QueryRequest;
import software.amazon.awssdk.services.dynamodb.model.QueryResponse;
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest;
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.GetObjectRequest;
import software.amazon.awssdk.services.s3.model.GetObjectResponse;
import software.amazon.awssdk.services.s3.model.NoSuchKeyException;
import software.amazon.awssdk.services.s3.model.PutObjectRequest;
import software.amazon.awssdk.services.s3.model.S3Exception;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.reflect.TypeToken;

import java.io.InputStreamReader;
import java.lang.reflect.Type;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.ThreadLocalRandom;
import java.util.stream.Collectors;

public class ChartGeneratorHandler implements RequestHandler<Map<String, Object>, String> {

    static {
        // Fix for "Fontconfig error: No writable cache directories" in AWS Lambda environment
        System.setProperty("user.home", "/tmp");
    }

    private final DynamoDbClient dynamoDbClient;
    private final S3Client s3Client;
    private final ChartGenerator chartGenerator;
    private final Gson gson;

    // Read AWS resource names from environment variables with defaults matching IaC
    private static final String TELEMETRY_TABLE = System.getenv("TELEMETRY_TABLE_NAME") != null 
            ? System.getenv("TELEMETRY_TABLE_NAME") : "IoT_Telemetry";
            
    private static final String METADATA_TABLE = System.getenv("METADATA_TABLE_NAME") != null 
            ? System.getenv("METADATA_TABLE_NAME") : "IoT_Metadata";
            
    private static final String BUCKET_NAME = System.getenv("S3_BUCKET_NAME") != null 
            ? System.getenv("S3_BUCKET_NAME") : "pilambdachart-charts";
            
    private static final String FILE_LIST_JSON_KEY = "output/file-list.json";
    private static final ZoneId DEFAULT_ZONE_ID = ZoneId.of("America/New_York");
    private static final int MAX_FILE_LIST_RETRIES = 8;
    private static final Type FILE_TREE_TYPE =
            new TypeToken<TreeMap<String, TreeMap<String, TreeMap<String, TreeMap<String, List<String>>>>>>() {}.getType();

    record GeneratedChartRef(int deviceId, int metricId, String fileKey, LocalDate date) {}

    record FileListSnapshot(
            TreeMap<String, TreeMap<String, TreeMap<String, TreeMap<String, List<String>>>>> fileTree,
            String eTag) {}

    public ChartGeneratorHandler() {
        this.dynamoDbClient = DynamoDbClient.create();
        this.s3Client = S3Client.create();
        this.chartGenerator = new ChartGenerator();
        this.gson = new GsonBuilder().setPrettyPrinting().create();
    }

    // Constructor for testing with mock clients
    public ChartGeneratorHandler(DynamoDbClient dynamoDbClient, S3Client s3Client) {
        this.dynamoDbClient = dynamoDbClient;
        this.s3Client = s3Client;
        this.chartGenerator = new ChartGenerator();
        this.gson = new GsonBuilder().setPrettyPrinting().create();
    }

    @Override
    public String handleRequest(Map<String, Object> input, Context context) {
        int deviceId = 1;
        ZoneId zoneId = DEFAULT_ZONE_ID;
        LocalDate targetDate = null;

        // 1. Parse device_id, timezone, and target date
        if (input != null) {
            if (input.containsKey("device_id")) {
                deviceId = parseId(input.get("device_id"));
            }
            
            if (input.containsKey("timezone")) {
                zoneId = ZoneId.of(String.valueOf(input.get("timezone")));
            } else {
                Map<String, String> devMeta = fetchMetadata("DEVICE", deviceId);
                if (devMeta.containsKey("Timezone")) {
                    try {
                        zoneId = ZoneId.of(devMeta.get("Timezone"));
                    } catch (Exception ignored) {}
                }
            }

            targetDate = LocalDate.now(zoneId);

            String dateVal = null;
            if (input.containsKey("target")) {
                dateVal = String.valueOf(input.get("target")).trim();
            }

            if (dateVal != null && !dateVal.isEmpty()) {
                String lower = dateVal.toLowerCase();
                try {
                    if ("today".equals(lower)) {
                        targetDate = LocalDate.now(zoneId);
                    } else if ("yesterday".equals(lower)) {
                        targetDate = LocalDate.now(zoneId).minusDays(1);
                    } else if (lower.endsWith("days ago") || lower.endsWith("day ago")) {
                        String numStr = lower.replace("days ago", "").replace("day ago", "").trim();
                        int days = Integer.parseInt(numStr);
                        targetDate = LocalDate.now(zoneId).minusDays(days);
                    } else {
                        targetDate = LocalDate.parse(dateVal);
                    }
                } catch (Exception e) {
                    context.getLogger().log("Invalid target date string '" + dateVal + "'. Expected YYYY-MM-DD, 'today', 'yesterday', or 'N days ago'. Defaulting to today.");
                    targetDate = LocalDate.now(zoneId);
                }
            }
        } else {
            targetDate = LocalDate.now(zoneId);
        }

        List<Integer> metricIds = parseMetricIds(input);
        String dateStr = targetDate.format(DateTimeFormatter.ofPattern("yyyyMMdd"));

        context.getLogger().log(String.format("Starting batch chart generation for Device=%d, Metrics=%s, Date=%s, TZ=%s",
                deviceId, metricIds, dateStr, zoneId.getId()));

        try {
            // 2. Look up device metadata once
            Map<String, String> deviceMetadata = fetchMetadata("DEVICE", deviceId);
            String deviceName = deviceMetadata.getOrDefault("Name", "Device " + deviceId);

            // 3. Collect newly uploaded charts and merge into file-list.json atomically at the end
            List<GeneratedChartRef> generatedCharts = new ArrayList<>();

            int generatedCount = 0;
            int skippedCount = 0;

            // 4. Process each metric ID for this device
            for (int metricId : metricIds) {
                Map<String, String> metricMetadata = fetchMetadata("METRIC", metricId);

                String metricName = metricMetadata.getOrDefault("Name", "Metric " + metricId);
                String unit = metricMetadata.getOrDefault("Unit", "");
                String chartType = metricMetadata.getOrDefault("ChartType", "XYLineChart");
                String icon = metricMetadata.getOrDefault("Icon", "📊");
                Double minYRange = null;
                if (metricMetadata.containsKey("MinYRange")) {
                    try {
                        minYRange = Double.parseDouble(metricMetadata.get("MinYRange"));
                    } catch (NumberFormatException ignored) {}
                }

                // Query DynamoDB for telemetry data
                List<TelemetryData> data = fetchTelemetryData(deviceId, metricId, targetDate, zoneId, context);
                if (data.isEmpty()) {
                    context.getLogger().log(String.format("No data found for Device=%d, Metric=%d (%s) on %s", deviceId, metricId, metricName, dateStr));
                    skippedCount++;
                    continue;
                }

                // Generate JFreeChart image bytes and JSON metadata sidecar
                String chartTitle = String.format("%s - %s on %s", deviceName, metricName, targetDate.format(DateTimeFormatter.ofPattern("yyyy/MM/dd")));
                String yAxisLabel = unit.isEmpty() ? metricName : String.format("%s (%s)", metricName, unit);

                ChartGenerator.RenderResult result = chartGenerator.generateChartWithMetadata(
                        data, chartTitle, yAxisLabel, chartType, deviceId, metricId, metricName, unit, minYRange, icon);
                if (result != null) {
                    // Upload PNG to S3
                    String s3Key = uploadToS3(result.getImageBytes(), deviceId, metricId, targetDate, dateStr, "image/png", ".png", context);
                    // Upload JSON sidecar to S3
                    uploadToS3(result.getJsonMetadata().getBytes(StandardCharsets.UTF_8),
                            deviceId, metricId, targetDate, dateStr, "application/json", ".json", context);
                    // Record relative key (without output/ prefix), matching ChartGeneratorCLI
                    String year = String.valueOf(targetDate.getYear());
                    String month = targetDate.format(DateTimeFormatter.ofPattern("MM"));
                    String fileKey = String.format("%d/%d/%s/%s/%d-%s.png", deviceId, metricId, year, month, metricId, dateStr);
                    generatedCharts.add(new GeneratedChartRef(deviceId, metricId, fileKey, targetDate));
                    generatedCount++;
                }
            }

            // 5. Merge into file-list.json using conditional S3 writes and export metadata.json
            if (!generatedCharts.isEmpty()) {
                mergeAndSaveFileListJson(generatedCharts, context);
                exportMetadataJson(context);
            }

            String summary = String.format("Batch complete for Device %d on %s: %d chart(s) generated, %d skipped.",
                    deviceId, dateStr, generatedCount, skippedCount);
            context.getLogger().log(summary);
            return summary;

        } catch (Exception e) {
            context.getLogger().log("Error during batch handler execution: " + e.getMessage());
            e.printStackTrace();
            return "Error: " + e.getMessage();
        }
    }

    private List<Integer> parseMetricIds(Map<String, Object> input) {
        List<Integer> metrics = new ArrayList<>();
        if (input == null) {
            return List.of(1, 2, 3, 4, 5);
        }

        if (input.containsKey("metrics")) {
            Object val = input.get("metrics");
            if (val instanceof List<?>) {
                for (Object item : (List<?>) val) {
                    try { metrics.add(parseId(item)); } catch (Exception ignored) {}
                }
            } else if (val != null) {
                String[] parts = String.valueOf(val).split(",");
                for (String part : parts) {
                    if (!part.trim().isEmpty()) {
                        try { metrics.add(Integer.parseInt(part.trim())); } catch (Exception ignored) {}
                    }
                }
            }
        }

        if (metrics.isEmpty()) {
            return List.of(1, 2, 3, 4, 5);
        }
        return metrics;
    }

    private int parseId(Object value) {
        if (value instanceof Number) {
            return ((Number) value).intValue();
        }
        return Integer.parseInt(String.valueOf(value).trim());
    }

    /**
     * Look up metadata registry configuration for a given EntityType and ID.
     */
    private Map<String, String> fetchMetadata(String entityType, int id) {
        Map<String, String> result = new HashMap<>();
        try {
            GetItemRequest request = GetItemRequest.builder()
                    .tableName(METADATA_TABLE)
                    .key(Map.of(
                            "EntityType", AttributeValue.builder().s(entityType).build(),
                            "ID", AttributeValue.builder().n(String.valueOf(id)).build()
                    ))
                    .build();
            
            GetItemResponse response = dynamoDbClient.getItem(request);
            if (response.hasItem() && response.item() != null) {
                Map<String, AttributeValue> item = response.item();
                if (item.containsKey("Name")) result.put("Name", item.get("Name").s());
                if (item.containsKey("Unit")) result.put("Unit", item.get("Unit").s());
                if (item.containsKey("ChartType")) result.put("ChartType", item.get("ChartType").s());
                if (item.containsKey("Location")) result.put("Location", item.get("Location").s());
                if (item.containsKey("Timezone")) result.put("Timezone", item.get("Timezone").s());
                if (item.containsKey("Icon")) result.put("Icon", item.get("Icon").s());
                if (item.containsKey("MinYRange") && item.get("MinYRange").n() != null) {
                    result.put("MinYRange", item.get("MinYRange").n());
                }
            }
        } catch (Exception e) {
            // Logs error but proceeds with clean fallbacks
            System.err.println("Could not read metadata from table " + METADATA_TABLE + " (using code fallback): " + e.getMessage());
        }
        return result;
    }

    /**
     * Query data from DynamoDB with UTC time boundary logic.
     */
    private List<TelemetryData> fetchTelemetryData(int deviceId, int metricId, LocalDate targetDate, ZoneId zoneId, Context context) {
        // Calculate timezone bounds relative to targetDate
        ZonedDateTime startLocal = ZonedDateTime.of(targetDate, LocalTime.MIN, zoneId);
        ZonedDateTime endLocal = ZonedDateTime.of(targetDate, LocalTime.MAX, zoneId);
        
        ZonedDateTime startUtc = startLocal.withZoneSameInstant(ZoneId.of("UTC"));
        ZonedDateTime endUtc = endLocal.withZoneSameInstant(ZoneId.of("UTC"));

        List<TelemetryData> allData = new ArrayList<>();
        int startYear = startUtc.getYear();
        int endYear = endUtc.getYear();

        // Query start year partition
        allData.addAll(fetchDataForPartition(deviceId, metricId, startYear, startUtc, endUtc, zoneId, context));
        
        // If query boundary spans a year rollover (e.g. Dec 31st local time), merge second year partition
        if (startYear != endYear) {
            allData.addAll(fetchDataForPartition(deviceId, metricId, endYear, startUtc, endUtc, zoneId, context));
        }

        // Sort telemetry data chronologically
        allData.sort(Comparator.comparing(TelemetryData::getTime));
        return allData;
    }

    private List<TelemetryData> fetchDataForPartition(int deviceId, int metricId, int year, ZonedDateTime startUtc, ZonedDateTime endUtc, ZoneId targetZoneId, Context context) {
        String pk = String.format("%d#%d#%d", deviceId, metricId, year);
        String startUtcStr = startUtc.format(DateTimeFormatter.ISO_INSTANT);
        String endUtcStr = endUtc.format(DateTimeFormatter.ISO_INSTANT);

        context.getLogger().log(String.format("Querying DynamoDB Partition PK='%s' SK BETWEEN '%s' AND '%s'", pk, startUtcStr, endUtcStr));

        QueryRequest queryRequest = QueryRequest.builder()
                .tableName(TELEMETRY_TABLE)
                .keyConditionExpression("Device_Metric_UTCYear = :pkVal AND #ts BETWEEN :startTs AND :endTs")
                .expressionAttributeNames(Map.of("#ts", "Timestamp"))
                .expressionAttributeValues(Map.of(
                        ":pkVal", AttributeValue.builder().s(pk).build(),
                        ":startTs", AttributeValue.builder().s(startUtcStr).build(),
                        ":endTs", AttributeValue.builder().s(endUtcStr).build()
                ))
                .build();

        QueryResponse response = dynamoDbClient.query(queryRequest);

        return response.items().stream()
                .map(item -> {
                    // Convert UTC timestamp back to configured local timezone offset for plotting
                    ZonedDateTime time = Instant.parse(item.get("Timestamp").s()).atZone(targetZoneId);
                    double value = Double.parseDouble(item.get("Value").n());
                    return new TelemetryData(time, value);
                })
                .collect(Collectors.toList());
    }

    /**
     * Upload chart asset bytes to S3 in hierarchical layout.
     */
    private String uploadToS3(byte[] content, int deviceId, int metricId, LocalDate date, String dateStr, String contentType, String ext, Context context) {
        String year = String.valueOf(date.getYear());
        String month = date.format(DateTimeFormatter.ofPattern("MM"));
        
        // Path: output/{deviceID}/{metricID}/{year}/{month}/{metricID}-YYYYMMDD.<ext>
        String s3Key = String.format("output/%d/%d/%s/%s/%d-%s%s", deviceId, metricId, year, month, metricId, dateStr, ext);

        PutObjectRequest putObjectRequest = PutObjectRequest.builder()
                .bucket(BUCKET_NAME)
                .key(s3Key)
                .contentType(contentType)
                .cacheControl("max-age=60")
                .build();

        s3Client.putObject(putObjectRequest, RequestBody.fromBytes(content));
        context.getLogger().log(String.format("Uploaded asset: s3://%s/%s (%s)", BUCKET_NAME, s3Key, contentType));
        return s3Key;
    }

    private void log(Context context, String message) {
        if (context != null && context.getLogger() != null) {
            context.getLogger().log(message);
        }
    }

    void sleepBeforeRetry(int attempt) throws InterruptedException {
        Thread.sleep(100L * attempt + ThreadLocalRandom.current().nextLong(50, 200));
    }

    /**
     * Download existing file-list.json and its ETag from S3.
     */
    FileListSnapshot loadFileListJson(Context context) {
        try {
            GetObjectRequest getObjectRequest = GetObjectRequest.builder()
                    .bucket(BUCKET_NAME)
                    .key(FILE_LIST_JSON_KEY)
                    .build();
            try (ResponseInputStream<GetObjectResponse> stream = s3Client.getObject(getObjectRequest);
                 InputStreamReader reader = new InputStreamReader(stream, StandardCharsets.UTF_8)) {
                TreeMap<String, TreeMap<String, TreeMap<String, TreeMap<String, List<String>>>>> fileTree =
                        gson.fromJson(reader, FILE_TREE_TYPE);
                String eTag = stream.response() != null ? stream.response().eTag() : null;
                return new FileListSnapshot(fileTree != null ? fileTree : new TreeMap<>(), eTag);
            }
        } catch (NoSuchKeyException e) {
            log(context, "file-list.json does not exist yet on S3; creating a new registry.");
            return new FileListSnapshot(new TreeMap<>(), null);
        } catch (S3Exception e) {
            if (e.statusCode() == 404) {
                log(context, "file-list.json not found on S3 (HTTP 404); creating a new registry.");
                return new FileListSnapshot(new TreeMap<>(), null);
            }
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException("Failed to load file-list.json from S3: " + e.getMessage(), e);
        }
    }

    /**
     * Merge generated key into in-memory fileTree. Returns true if the key was newly added.
     */
    private boolean updateFileListInMemory(
            TreeMap<String, TreeMap<String, TreeMap<String, TreeMap<String, List<String>>>>> fileTree,
            int deviceId, int metricId, String newImageKey, LocalDate date) {
        String devKey = String.valueOf(deviceId);
        String metKey = String.valueOf(metricId);
        String yrKey = String.valueOf(date.getYear());
        String moKey = date.format(DateTimeFormatter.ofPattern("MM"));

        TreeMap<String, TreeMap<String, TreeMap<String, List<String>>>> metricsMap = fileTree.computeIfAbsent(devKey, k -> new TreeMap<>());
        TreeMap<String, TreeMap<String, List<String>>> yearsMap = metricsMap.computeIfAbsent(metKey, k -> new TreeMap<>());
        TreeMap<String, List<String>> monthsMap = yearsMap.computeIfAbsent(yrKey, k -> new TreeMap<>());
        List<String> images = monthsMap.computeIfAbsent(moKey, k -> new ArrayList<>());

        if (!images.contains(newImageKey)) {
            images.add(newImageKey);
            Collections.sort(images);
            return true;
        }
        return false;
    }

    /**
     * Atomically merge newly generated chart references into S3 file-list.json using
     * conditional writes (If-Match / If-None-Match) with reload-and-retry on conflict.
     */
    void mergeAndSaveFileListJson(List<GeneratedChartRef> generatedCharts, Context context) {
        for (int attempt = 1; attempt <= MAX_FILE_LIST_RETRIES; attempt++) {
            FileListSnapshot snapshot = loadFileListJson(context);
            boolean changed = false;
            for (GeneratedChartRef ref : generatedCharts) {
                if (updateFileListInMemory(snapshot.fileTree(), ref.deviceId(), ref.metricId(), ref.fileKey(), ref.date())) {
                    changed = true;
                }
            }

            if (!changed) {
                log(context, "file-list.json already contains all generated keys; skipping S3 write.");
                return;
            }

            String json = gson.toJson(snapshot.fileTree());
            PutObjectRequest.Builder putBuilder = PutObjectRequest.builder()
                    .bucket(BUCKET_NAME)
                    .key(FILE_LIST_JSON_KEY)
                    .contentType("application/json")
                    .cacheControl("public, max-age=60");

            if (snapshot.eTag() != null && !snapshot.eTag().isEmpty()) {
                putBuilder.ifMatch(snapshot.eTag());
            } else {
                putBuilder.ifNoneMatch("*");
            }

            try {
                s3Client.putObject(putBuilder.build(), RequestBody.fromString(json, StandardCharsets.UTF_8));
                log(context, "Successfully updated file-list.json on S3 (attempt " + attempt + ")");
                return;
            } catch (S3Exception e) {
                if (e.statusCode() == 412 || e.statusCode() == 409) {
                    log(context, "Concurrent update conflict on file-list.json (HTTP " + e.statusCode()
                            + ", attempt " + attempt + "/" + MAX_FILE_LIST_RETRIES + "); reloading and retrying...");
                    if (attempt < MAX_FILE_LIST_RETRIES) {
                        try {
                            sleepBeforeRetry(attempt);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            throw new IllegalStateException("Interrupted while retrying file-list.json update.", ie);
                        }
                    }
                    continue;
                }
                throw e;
            }
        }
        throw new IllegalStateException(
                "Failed to update file-list.json after " + MAX_FILE_LIST_RETRIES + " attempts due to concurrent modifications.");
    }

    /**
     * Export all device and metric metadata from IoT_Metadata table to output/metadata.json on S3.
     */
    private void exportMetadataJson(Context context) {
        try {
            Map<String, Object> root = new HashMap<>();
            Map<String, Map<String, Object>> metricsMap = new HashMap<>();
            Map<String, Map<String, Object>> devicesMap = new HashMap<>();

            software.amazon.awssdk.services.dynamodb.model.ScanRequest scanReq =
                software.amazon.awssdk.services.dynamodb.model.ScanRequest.builder()
                    .tableName(METADATA_TABLE)
                    .build();
            software.amazon.awssdk.services.dynamodb.model.ScanResponse scanResp = dynamoDbClient.scan(scanReq);

            if (scanResp.hasItems()) {
                for (Map<String, AttributeValue> item : scanResp.items()) {
                    if (!item.containsKey("EntityType") || !item.containsKey("ID")) continue;
                    String entityType = item.get("EntityType").s();
                    String id = item.get("ID").n() != null ? item.get("ID").n() : item.get("ID").s();

                    Map<String, Object> m = new HashMap<>();
                    if (item.containsKey("Name")) m.put("name", item.get("Name").s());
                    if (item.containsKey("Unit")) m.put("unit", item.get("Unit").s());
                    if (item.containsKey("ChartType")) m.put("chartType", item.get("ChartType").s());
                    if (item.containsKey("Location")) m.put("location", item.get("Location").s());
                    if (item.containsKey("Icon")) m.put("icon", item.get("Icon").s());
                    if (item.containsKey("MinYRange") && item.get("MinYRange").n() != null) {
                        try { m.put("minYRange", Double.parseDouble(item.get("MinYRange").n())); } catch (Exception ignored) {}
                    }

                    if ("METRIC".equalsIgnoreCase(entityType)) {
                        metricsMap.put(id, m);
                    } else if ("DEVICE".equalsIgnoreCase(entityType)) {
                        if (item.containsKey("Timezone")) {
                            m.put("timezone", item.get("Timezone").s());
                        } else {
                            m.put("timezone", DEFAULT_ZONE_ID.getId());
                        }
                        devicesMap.put(id, m);
                    }
                }
            }

            root.put("metrics", metricsMap);
            root.put("devices", devicesMap);

            String json = gson.toJson(root);
            PutObjectRequest putObjectRequest = PutObjectRequest.builder()
                    .bucket(BUCKET_NAME)
                    .key("output/metadata.json")
                    .contentType("application/json")
                    .cacheControl("public, max-age=60")
                    .build();

            s3Client.putObject(putObjectRequest, RequestBody.fromString(json, StandardCharsets.UTF_8));
            context.getLogger().log("Successfully updated output/metadata.json on S3");
        } catch (Exception e) {
            context.getLogger().log("Could not export output/metadata.json to S3: " + e.getMessage());
        }
    }
}
