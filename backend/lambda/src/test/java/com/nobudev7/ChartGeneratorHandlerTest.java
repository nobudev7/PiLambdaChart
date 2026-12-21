package com.nobudev7;

import com.nobudev7.ChartGeneratorHandler.GeneratedChartRef;
import org.junit.jupiter.api.Test;
import software.amazon.awssdk.core.ResponseInputStream;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.http.AbortableInputStream;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.GetObjectRequest;
import software.amazon.awssdk.services.s3.model.GetObjectResponse;
import software.amazon.awssdk.services.s3.model.NoSuchKeyException;
import software.amazon.awssdk.services.s3.model.PutObjectRequest;
import software.amazon.awssdk.services.s3.model.PutObjectResponse;
import software.amazon.awssdk.services.s3.model.S3Exception;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

public class ChartGeneratorHandlerTest {

    private static ChartGeneratorHandler newHandler(S3Client s3Client) {
        return new ChartGeneratorHandler(null, s3Client) {
            @Override
            void sleepBeforeRetry(int attempt) {
                // No-op so retry tests run instantaneously
            }
        };
    }

    private static class FakeS3Client implements S3Client {
        String content;
        String eTag;
        final List<PutObjectRequest> putRequests = new ArrayList<>();
        Runnable beforePutHook;

        @Override
        public String serviceName() {
            return "s3";
        }

        @Override
        public void close() {
        }

        @Override
        public ResponseInputStream<GetObjectResponse> getObject(GetObjectRequest getObjectRequest) {
            if (content == null) {
                throw NoSuchKeyException.builder().statusCode(404).message("NoSuchKey").build();
            }
            GetObjectResponse response = GetObjectResponse.builder().eTag(eTag).build();
            ByteArrayInputStream in = new ByteArrayInputStream(content.getBytes(StandardCharsets.UTF_8));
            return new ResponseInputStream<>(response, AbortableInputStream.create(in));
        }

        @Override
        public PutObjectResponse putObject(PutObjectRequest putObjectRequest, RequestBody requestBody) {
            putRequests.add(putObjectRequest);
            if (beforePutHook != null) {
                beforePutHook.run();
            }
            if (putObjectRequest.ifNoneMatch() != null && "*".equals(putObjectRequest.ifNoneMatch())) {
                if (content != null) {
                    throw S3Exception.builder().statusCode(412).message("PreconditionFailed").build();
                }
            }
            if (putObjectRequest.ifMatch() != null) {
                if (eTag == null || !putObjectRequest.ifMatch().equals(eTag)) {
                    throw S3Exception.builder().statusCode(412).message("PreconditionFailed").build();
                }
            }
            try {
                content = new String(requestBody.contentStreamProvider().newStream().readAllBytes(), StandardCharsets.UTF_8);
            } catch (IOException e) {
                throw new RuntimeException(e);
            }
            eTag = "\"v" + (putRequests.size() + 1) + "\"";
            return PutObjectResponse.builder().eTag(eTag).build();
        }
    }

    @Test
    public void testMergeAndSaveFileListJson_CreatesNewObjectWithIfNoneMatch() {
        FakeS3Client s3 = new FakeS3Client();
        ChartGeneratorHandler handler = newHandler(s3);

        List<GeneratedChartRef> refs = List.of(
                new GeneratedChartRef(3, 1, "3/1/2026/12/1-20261221.png", LocalDate.of(2026, 12, 21))
        );
        handler.mergeAndSaveFileListJson(refs, null);

        assertEquals(1, s3.putRequests.size());
        assertEquals("*", s3.putRequests.get(0).ifNoneMatch());
        assertNull(s3.putRequests.get(0).ifMatch());
        assertTrue(s3.content.contains("3/1/2026/12/1-20261221.png"));
    }

    @Test
    public void testMergeAndSaveFileListJson_RetriesOnConcurrent412AndPreservesBothDevices() {
        FakeS3Client s3 = new FakeS3Client();
        s3.content = "{}";
        s3.eTag = "\"v1\"";

        AtomicInteger hookCalls = new AtomicInteger(0);
        s3.beforePutHook = () -> {
            if (hookCalls.incrementAndGet() == 1) {
                // Simulate Device 2 updating file-list.json concurrently between Device 3's GET and PUT
                s3.content = """
                        {
                          "2": {
                            "1": {
                              "2026": {
                                "12": ["2/1/2026/12/1-20261220.png"]
                              }
                            }
                          }
                        }
                        """;
                s3.eTag = "\"v2\"";
            }
        };

        ChartGeneratorHandler handler = newHandler(s3);
        List<GeneratedChartRef> refs = List.of(
                new GeneratedChartRef(3, 1, "3/1/2026/12/1-20261221.png", LocalDate.of(2026, 12, 21))
        );
        handler.mergeAndSaveFileListJson(refs, null);

        assertEquals(2, s3.putRequests.size());
        assertEquals("\"v1\"", s3.putRequests.get(0).ifMatch());
        assertEquals("\"v2\"", s3.putRequests.get(1).ifMatch());
        assertTrue(s3.content.contains("2/1/2026/12/1-20261220.png"), "Concurrent Device 2 entry must be preserved");
        assertTrue(s3.content.contains("3/1/2026/12/1-20261221.png"), "Device 3 entry must be added");
    }

    @Test
    public void testMergeAndSaveFileListJson_SkipsPutWhenAlreadyPresent() {
        FakeS3Client s3 = new FakeS3Client();
        s3.content = """
                {
                  "3": {
                    "1": {
                      "2026": {
                        "12": ["3/1/2026/12/1-20261221.png"]
                      }
                    }
                  }
                }
                """;
        s3.eTag = "\"v1\"";

        ChartGeneratorHandler handler = newHandler(s3);
        List<GeneratedChartRef> refs = List.of(
                new GeneratedChartRef(3, 1, "3/1/2026/12/1-20261221.png", LocalDate.of(2026, 12, 21))
        );
        handler.mergeAndSaveFileListJson(refs, null);

        assertEquals(0, s3.putRequests.size());
    }

    @Test
    public void testMergeAndSaveFileListJson_ThrowsAfterMaxRetries() {
        FakeS3Client s3 = new FakeS3Client();
        s3.content = "{}";
        s3.eTag = "\"v1\"";

        AtomicInteger version = new AtomicInteger(1);
        s3.beforePutHook = () -> {
            s3.eTag = "\"concurrent-" + version.incrementAndGet() + "\"";
        };

        ChartGeneratorHandler handler = newHandler(s3);
        List<GeneratedChartRef> refs = List.of(
                new GeneratedChartRef(3, 1, "3/1/2026/12/1-20261221.png", LocalDate.of(2026, 12, 21))
        );

        assertThrows(IllegalStateException.class, () -> handler.mergeAndSaveFileListJson(refs, null));
        assertEquals(8, s3.putRequests.size());
    }
}
